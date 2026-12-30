import { CNC_GUARDRAILS } from './cncConstants.js';
import {
  REMNANT_MODES,
  computeRemnantPlan,
  computeTier1RemnantPlan,
  finalizeTier2RemnantPlan,
} from './remnantOptimizer.js';
import { buildFullRipCutContour } from './ripCutAdjuster.js';
import {
  computeArcGeometry,
  computeSheetBounds,
  distancePointToContourExact,
  isPointInPolygon,
  sampleContourPoints,
  validateSheet,
} from './sheetValidator.js';

/**
 * Bộ tối ưu đường cắt tổng hợp (1 chế độ Tối Ưu duy nhất so sánh trực tiếp với Tệp gốc)
 * theo hệ trục thực tế máy Bodor:
 * - Gốc đậu đầu cắt (góc Dưới-Phải bàn máy): (X = 0, Y = 0)
 * - Chiều Phải -> Trái ngang khổ tôn: tăng Y (0 -> 1200 mm)
 * - Chiều Dưới -> Trên dọc cuộn tôn: tăng X (0 -> X_max), kết thúc sát Đường cắt đứt cuối tấm X_max
 * - Không phát lệnh về gốc G00 X0.0 Y0.0 Z0.0 ở cuối tệp và không cộng đoạn về gốc vào Tổng Không Tải.
 * - Hỗ trợ cây lồng phôi chẵn-lẻ đa tầng (Cấp 0 -> 1 -> 2 -> 3) và đường chia dấu ngã (luôn cắt trước khung ngoài).
 * - Chia cung tròn G02/G03 theo chuẩn R (< 180°, giữ đúng tâm & chiều cung) khi mở khóa điểm bắt đầu / Cắt nối cầu.
 * - Khóa thứ tự: tính Tôn thừa giữ lại (Tầng 1) TRƯỚC rồi nạp vào hình học va chạm để cấm tuyệt đối cầu nối đè hoặc chạm < 1 mm vào tôn thừa.
 * - Ưu tiên Cầu nối kiêm chẻ xương (tầm với tối đa 300 mm) xuyên qua cổ mảng đặc nặng >= 0.15 m² để vừa giảm điểm bắt đầu vừa chẻ đôi mảng phế liệu.
 * - Xẻ nửa chi tiết theo cột Y khi tiết kiệm >= ngưỡng (mặc định 150 mm) / điểm bắt đầu tăng thêm.
 * - 2 chế độ cắt lỗ trổ: 'before' (Trước), 'after' (Sau) — đường chia dấu ngã & phôi Cấp 2 luôn cắt trước.
 *
 * Lớp lõi thuần JS — tuyệt đối không phụ thuộc DOM hay React.
 */

const EPS = 1e-6;
const TWO_PI = Math.PI * 2;
const MIN_CLEAN_G01 = CNC_GUARDRAILS.MIN_CLEAN_STRAIGHT_MM; // 15 mm
const MIN_SPLIT_FRAGMENT_MM = 2.5;
const MIN_ARC_SPLIT_MM = 4.0;
const SAFE_CUT_X_TIE_TOL_MM = 0.15;
const BRIDGE_OBSTACLE_CLEARANCE_MM = 0.5;
const BRIDGE_REMNANT_CLEARANCE_MM = CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.REMNANT_CLEARANCE_MM; // 1.0 mm
const SKELETON_BRIDGE_STANDOFF_MM = Math.max(
  0.5,
  CNC_GUARDRAILS.REMNANT_DEFAULTS.RELIEF_PART_STANDOFF_MM,
); // >= 0.5 mm sau làm tròn 1 chữ số thập phân
const MIN_PIERCE_CORRIDOR_MM = CNC_GUARDRAILS.REMNANT_DEFAULTS.MIN_RELIEF_CORRIDOR_WIDTH_MM; // 30 mm
const HEAVY_POCKET_MIN_AREA_MM2 = CNC_GUARDRAILS.REMNANT_DEFAULTS.HEAVY_POCKET_MIN_AREA_MM2; // 150000 mm²
const FIRST_PIERCE_MAX_EXTRA_ORIGIN_MM =
  CNC_GUARDRAILS.FIRST_PIERCE_ORIGIN_GUARD.MAX_EXTRA_DIST_FROM_ORIGIN_MM; // 180 mm
const FIRST_PIERCE_ORIGIN_WEIGHT =
  CNC_GUARDRAILS.FIRST_PIERCE_ORIGIN_GUARD.ORIGIN_PROXIMITY_WEIGHT; // 0.35
const SAFE_MAX_EXTRA_BACKTRACK_X_MM =
  CNC_GUARDRAILS.SAFE_CYCLE_SCHEDULING.MAX_EXTRA_BACKTRACK_X_MM; // 80 mm
const ORIGIN_POINT = Object.freeze({ x: 0, y: 0, z: 0 });

export const OPTIMIZE_MODES = Object.freeze({
  OPTIMAL: 'optimal',
});

export const HOLE_CUT_MODES = Object.freeze({
  BEFORE: 'before',
  AFTER: 'after',
});

function round1(value) {
  const r = Math.round(value * 10) / 10;
  return Object.is(r, -0) ? 0 : r;
}

function normalizeAngle(angle) {
  let a = angle % TWO_PI;
  if (a < 0) a += TWO_PI;
  return a;
}

function isAngleOnArcSweep(angle, startAngle, sweep, tol = 1e-5) {
  const ns = normalizeAngle(startAngle);
  const na = normalizeAngle(angle);
  if (sweep > 0) {
    return normalizeAngle(na - ns) <= sweep + tol;
  }
  return normalizeAngle(ns - na) <= Math.abs(sweep) + tol;
}

function clonePoint(pt) {
  return {
    x: round1(pt.x),
    y: round1(pt.y),
    z: round1(pt.z ?? 0),
  };
}

function dist2D(a, b) {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

export function computeSegmentLength(seg) {
  if (!seg) return 0;
  if (seg.type === 'G02' || seg.type === 'G03') {
    const arc = computeArcGeometry(seg.from, seg.to, seg.radius, seg.type);
    if (arc) {
      return Math.abs(arc.sweep) * arc.radius;
    }
  }
  return dist2D(seg.from, seg.to);
}

function isArcSegment(seg) {
  return Boolean(seg && (seg.type === 'G02' || seg.type === 'G03'));
}

function isCleanStraightSegment(seg, minLength = MIN_CLEAN_G01) {
  return Boolean(seg && seg.type === 'G01' && computeSegmentLength(seg) >= minLength - EPS);
}

function cloneSegment(seg) {
  const out = {
    type: seg.type,
    from: clonePoint(seg.from),
    to: clonePoint(seg.to),
  };
  if (isArcSegment(seg)) {
    out.radius = round1(seg.radius);
  }
  if (seg.isBridge) {
    out.isBridge = true;
  }
  if (seg.bridgeKind) {
    out.bridgeKind = seg.bridgeKind;
  }
  return out;
}

function reverseSegment(seg) {
  let type = seg.type;
  if (type === 'G02') type = 'G03';
  else if (type === 'G03') type = 'G02';

  const out = {
    type,
    from: clonePoint(seg.to),
    to: clonePoint(seg.from),
  };
  if (type === 'G02' || type === 'G03') {
    out.radius = round1(seg.radius);
  }
  if (seg.isBridge) {
    out.isBridge = true;
  }
  if (seg.bridgeKind) {
    out.bridgeKind = seg.bridgeKind;
  }
  return out;
}

function reverseSegments(segments) {
  const reversed = [];
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    reversed.push(reverseSegment(segments[i]));
  }
  return reversed;
}

function interpolateOnLine(from, to, distanceFromStart, segLen) {
  const t = segLen > EPS ? Math.max(0, Math.min(1, distanceFromStart / segLen)) : 0;
  return {
    x: round1(from.x + (to.x - from.x) * t),
    y: round1(from.y + (to.y - from.y) * t),
    z: round1(from.z ?? 0),
  };
}

// ============================================================================
// HÌNH HỌC CHIA CUNG TRÒN G02/G03 CHUẨN R (< 180°, GIỮ ĐÚNG TÂM & CHIỀU CUNG)
// ============================================================================

/**
 * Chiếu điểm targetPoint lên cung tròn G02/G03.
 * @returns {{ point: {x:number,y:number,z:number}, u: number, offset: number, distance: number, arcLen: number } | null}
 */
export function projectPointOntoArc(seg, targetPoint) {
  if (!isArcSegment(seg) || !targetPoint) return null;
  const arc = computeArcGeometry(seg.from, seg.to, seg.radius, seg.type);
  if (!arc || arc.radius < EPS) return null;

  const arcLen = Math.abs(arc.sweep) * arc.radius;
  const ang = Math.atan2(targetPoint.y - arc.cy, targetPoint.x - arc.cx);
  const absSweep = Math.abs(arc.sweep);

  let delta;
  if (arc.sweep > 0) {
    delta = normalizeAngle(ang - arc.startAngle);
  } else {
    delta = normalizeAngle(arc.startAngle - ang);
  }

  let u;
  if (delta <= absSweep + 1e-5) {
    u = Math.max(0, Math.min(1, delta / absSweep));
  } else {
    const d0 = dist2D(targetPoint, seg.from);
    const d1 = dist2D(targetPoint, seg.to);
    u = d0 <= d1 ? 0 : 1;
  }

  const chosenAng = arc.startAngle + arc.sweep * u;
  const rawX = arc.cx + arc.radius * Math.cos(chosenAng);
  const rawY = arc.cy + arc.radius * Math.sin(chosenAng);
  const snapped = snapPointToArcGrid1(rawX, rawY, arc, seg.from.z ?? 0);

  return {
    point: snapped,
    u,
    offset: u * arcLen,
    distance: dist2D(targetPoint, snapped),
    arcLen,
  };
}

/**
 * Chọn đỉnh lưới 0.1 mm (chuẩn 1 thập phân SeYoung) gần nhất với đường tròn tâm (cx, cy) bán kính R
 * để triệt tiêu trôi tâm trên các cung bán kính lớn (R707, R2278.9...).
 */
function snapPointToArcGrid1(exactX, exactY, arc, z = 0) {
  const bx = Math.floor(exactX * 10) / 10;
  const by = Math.floor(exactY * 10) / 10;
  let best = { x: round1(exactX), y: round1(exactY), z: round1(z) };
  let bestErr = Number.POSITIVE_INFINITY;

  for (const dx of [0, 0.1]) {
    for (const dy of [0, 0.1]) {
      const cx = round1(bx + dx);
      const cy = round1(by + dy);
      const radErr = Math.abs(Math.hypot(cx - arc.cx, cy - arc.cy) - arc.radius);
      if (radErr < bestErr) {
        bestErr = radErr;
        best = { x: cx, y: cy, z: round1(z) };
      }
    }
  }
  return best;
}

function buildValidatedSubArcSegments(from, to, origArc, type, depth = 0) {
  const chord = dist2D(from, to);
  if (chord < 2.0) return null;

  let rOut = round1(origArc.radius);
  if (chord > 2 * rOut - 0.05) {
    rOut = round1(chord / 2 + 0.1);
  }

  // Tính góc quét lý thuyết trên cung gốc để đảm bảo mỗi cung con < 180° (dùng R > 0)
  const a0 = Math.atan2(from.y - origArc.cy, from.x - origArc.cx);
  const a1 = Math.atan2(to.y - origArc.cy, to.x - origArc.cx);
  const delta = origArc.isCCW ? normalizeAngle(a1 - a0) : normalizeAngle(a0 - a1);

  if (delta >= Math.PI - 0.02 && depth < 3) {
    const midAngle = origArc.isCCW ? a0 + delta * 0.5 : a0 - delta * 0.5;
    const midExactX = origArc.cx + origArc.radius * Math.cos(midAngle);
    const midExactY = origArc.cy + origArc.radius * Math.sin(midAngle);
    const midPt = snapPointToArcGrid1(midExactX, midExactY, origArc, from.z ?? 0);
    const left = buildValidatedSubArcSegments(from, midPt, origArc, type, depth + 1);
    const right = buildValidatedSubArcSegments(midPt, to, origArc, type, depth + 1);
    if (!left || !right) return null;
    return [...left, ...right];
  }

  const subArc = computeArcGeometry(from, to, rOut, type);
  if (!subArc) return null;
  if (subArc.isCCW !== origArc.isCCW) return null;
  if (Math.abs(subArc.sweep) >= Math.PI - 1e-4) return null;

  // Hậu kiểm sai số biên dạng tại 25%, 50%, 75% so với đường tròn gốc
  for (const frac of [0.25, 0.5, 0.75]) {
    const ang = subArc.startAngle + subArc.sweep * frac;
    const px = subArc.cx + subArc.radius * Math.cos(ang);
    const py = subArc.cy + subArc.radius * Math.sin(ang);
    const dev = Math.abs(Math.hypot(px - origArc.cx, py - origArc.cy) - origArc.radius);
    if (dev > 0.25) return null;
  }

  return [
    {
      type,
      from: clonePoint(from),
      to: clonePoint(to),
      radius: rOut,
    },
  ];
}

/**
 * Tách 1 cung tròn G02/G03 tại tham số u ∈ (0, 1) thành 2 chuỗi cung con chuẩn R > 0 (< 180°),
 * bảo toàn đúng tâm O, bán kính R và chiều quay CW/CCW.
 * @returns {{ splitPoint: {x:number,y:number,z:number}, firstSegments: Array, secondSegments: Array } | null}
 */
export function splitArcSegment(seg, u) {
  if (!isArcSegment(seg)) return null;
  if (!Number.isFinite(u) || u <= 0.001 || u >= 0.999) return null;

  const arc = computeArcGeometry(seg.from, seg.to, seg.radius, seg.type);
  if (!arc || arc.radius < 2.0) return null;

  const arcLen = Math.abs(arc.sweep) * arc.radius;
  const len1 = arcLen * u;
  const len2 = arcLen * (1 - u);
  if (len1 < MIN_ARC_SPLIT_MM || len2 < MIN_ARC_SPLIT_MM) return null;

  const splitAngle = arc.startAngle + arc.sweep * u;
  const exactX = arc.cx + arc.radius * Math.cos(splitAngle);
  const exactY = arc.cy + arc.radius * Math.sin(splitAngle);
  const splitPoint = snapPointToArcGrid1(exactX, exactY, arc, seg.from.z ?? 0);

  if (dist2D(splitPoint, seg.from) < MIN_SPLIT_FRAGMENT_MM || dist2D(splitPoint, seg.to) < MIN_SPLIT_FRAGMENT_MM) {
    return null;
  }

  const firstSegments = buildValidatedSubArcSegments(seg.from, splitPoint, arc, seg.type);
  const secondSegments = buildValidatedSubArcSegments(splitPoint, seg.to, arc, seg.type);
  if (!firstSegments || !secondSegments) return null;

  return {
    splitPoint,
    firstSegments,
    secondSegments,
  };
}

/**
 * Xây lại danh sách đoạn cắt của contour khép kín bắt đầu tại điểm (segIndex, offsetOnSeg).
 * - offsetOnSeg === 0: xoay đúng tại đỉnh segs[segIndex].from.
 * - offsetOnSeg > 0 trên G01: tách đoạn thẳng G01 tại điểm trung gian.
 * - offsetOnSeg > 0 trên G02/G03: chia cung tròn chuẩn R (< 180°, giữ tâm & chiều cung).
 */
function buildRotatedClosedContour(contour, segIndex, offsetOnSeg, extraMeta = {}) {
  const segs = contour.segments;
  const targetSeg = segs[segIndex];
  const segLen = computeSegmentLength(targetSeg);

  if (offsetOnSeg <= EPS || offsetOnSeg >= segLen - EPS) {
    const startIdx = offsetOnSeg >= segLen - EPS ? (segIndex + 1) % segs.length : segIndex;
    const rotated = [
      ...segs.slice(startIdx).map(cloneSegment),
      ...segs.slice(0, startIdx).map(cloneSegment),
    ];
    const startPoint = clonePoint(rotated[0].from);
    const endPoint = clonePoint(rotated[rotated.length - 1].to);
    return {
      ...contour,
      ...extraMeta,
      startPoint,
      endPoint,
      segments: rotated,
      isClosed: true,
    };
  }

  if (isArcSegment(targetSeg)) {
    const u = segLen > EPS ? offsetOnSeg / segLen : 0;
    const split = splitArcSegment(targetSeg, u);
    if (!split) {
      const nearestIdx = u >= 0.5 ? (segIndex + 1) % segs.length : segIndex;
      return buildRotatedClosedContour(contour, nearestIdx, 0, extraMeta);
    }
    const rotated = [
      ...split.secondSegments,
      ...segs.slice(segIndex + 1).map(cloneSegment),
      ...segs.slice(0, segIndex).map(cloneSegment),
      ...split.firstSegments,
    ];
    return {
      ...contour,
      ...extraMeta,
      startPoint: clonePoint(split.splitPoint),
      endPoint: clonePoint(split.splitPoint),
      segments: rotated,
      isClosed: true,
    };
  }

  const splitPt = interpolateOnLine(targetSeg.from, targetSeg.to, offsetOnSeg, segLen);
  const firstHalf = {
    type: 'G01',
    from: clonePoint(splitPt),
    to: clonePoint(targetSeg.to),
  };
  const lastHalf = {
    type: 'G01',
    from: clonePoint(targetSeg.from),
    to: clonePoint(splitPt),
  };

  const rotated = [
    firstHalf,
    ...segs.slice(segIndex + 1).map(cloneSegment),
    ...segs.slice(0, segIndex).map(cloneSegment),
    lastHalf,
  ];

  return {
    ...contour,
    ...extraMeta,
    startPoint: clonePoint(splitPt),
    endPoint: clonePoint(splitPt),
    segments: rotated,
    isClosed: true,
  };
}

/**
 * Tìm điểm bắt đầu cắt hợp lệ gần targetPoint nhất cho biên ngoài chi tiết:
 * - Đoạn thẳng G01 sạch (>= 15 mm), né rãnh khía mí nhỏ (< 15 mm).
 * - Cung tròn G02/G03: cho phép bắt đầu tại đỉnh góc đầu/cuối VÀ trực tiếp trên thân cung (>= 15 mm).
 */
export function findBestCleanStartOnContour(contour, targetPoint) {
  if (!contour || !Array.isArray(contour.segments) || contour.segments.length === 0) {
    return null;
  }

  const segs = contour.segments;
  const n = segs.length;
  let best = null;

  const consider = (segIndex, offset, point) => {
    const d = dist2D(targetPoint, point);
    if (!best || d < best.distance) {
      best = { segIndex, offset, point, distance: d };
    }
  };

  for (let i = 0; i < n; i += 1) {
    const seg = segs[i];

    // 1. Cung tròn G02/G03: đỉnh đầu, đỉnh cuối VÀ điểm chiếu trực tiếp trên thân cung
    if (isArcSegment(seg)) {
      consider(i, 0, clonePoint(seg.from));
      const nextIdx = (i + 1) % n;
      consider(nextIdx, 0, clonePoint(segs[nextIdx].from));

      const arcLen = computeSegmentLength(seg);
      if (arcLen >= MIN_CLEAN_G01) {
        const proj = projectPointOntoArc(seg, targetPoint);
        if (proj && proj.offset >= MIN_ARC_SPLIT_MM && proj.offset <= arcLen - MIN_ARC_SPLIT_MM) {
          const splitCheck = splitArcSegment(seg, proj.u);
          if (splitCheck) {
            consider(i, proj.offset, splitCheck.splitPoint);
          }
        }
      }
      continue;
    }

    // 2. Đoạn thẳng G01 sạch (>= 15 mm), né rãnh khía mí nhỏ (< 15 mm)
    if (!isCleanStraightSegment(seg, MIN_CLEAN_G01)) continue;

    const segLen = computeSegmentLength(seg);
    const prevSeg = segs[(i - 1 + n) % n];
    const nextSeg = segs[(i + 1) % n];

    const prevAllowed = isCleanStraightSegment(prevSeg, MIN_CLEAN_G01) || isArcSegment(prevSeg);
    const nextAllowed = isCleanStraightSegment(nextSeg, MIN_CLEAN_G01) || isArcSegment(nextSeg);
    const safeInset = Math.min(5, Math.max(3, segLen * 0.2));

    const dx = seg.to.x - seg.from.x;
    const dy = seg.to.y - seg.from.y;
    let proj = ((targetPoint.x - seg.from.x) * dx + (targetPoint.y - seg.from.y) * dy) / segLen;

    const minOffset = prevAllowed ? 0 : safeInset;
    const maxOffset = nextAllowed ? segLen : segLen - safeInset;
    proj = Math.max(minOffset, Math.min(maxOffset, proj));

    let chosenOffset = proj;
    if (chosenOffset > 0 && chosenOffset < MIN_SPLIT_FRAGMENT_MM) {
      chosenOffset = prevAllowed ? 0 : Math.max(MIN_SPLIT_FRAGMENT_MM, safeInset);
    } else if (chosenOffset > segLen - MIN_SPLIT_FRAGMENT_MM && chosenOffset < segLen) {
      chosenOffset = nextAllowed ? segLen : segLen - Math.max(MIN_SPLIT_FRAGMENT_MM, safeInset);
    }

    let segIndex = i;
    if (chosenOffset >= segLen - EPS) {
      if (nextAllowed) {
        segIndex = (i + 1) % n;
        chosenOffset = 0;
      } else {
        chosenOffset = segLen - safeInset;
      }
    }

    let finalPt =
      chosenOffset <= EPS
        ? clonePoint(segs[segIndex].from)
        : interpolateOnLine(seg.from, seg.to, chosenOffset, segLen);

    if (chosenOffset > EPS && (dist2D(finalPt, seg.from) < 1.5 || dist2D(finalPt, seg.to) < 1.5)) {
      chosenOffset = segLen / 2;
      finalPt = interpolateOnLine(seg.from, seg.to, chosenOffset, segLen);
    }

    consider(segIndex, chosenOffset, finalPt);
  }

  return best;
}

/**
 * Tìm điểm bắt đầu gần đầu cắt nhất có thể cho cổ trổ & lỗ tyren (tròn G02/G03 hoặc vuông/chữ nhật G01).
 */
export function findNearestStartOnHole(contour, targetPoint) {
  if (!contour || !Array.isArray(contour.segments) || contour.segments.length === 0) {
    return null;
  }

  const segs = contour.segments;
  let best = null;

  const consider = (segIndex, offset, point) => {
    const d = dist2D(targetPoint, point);
    if (!best || d < best.distance) {
      best = { segIndex, offset, point, distance: d };
    }
  };

  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    consider(i, 0, clonePoint(seg.from));

    if (seg.type === 'G01') {
      const len = computeSegmentLength(seg);
      if (len >= 8) {
        const dx = seg.to.x - seg.from.x;
        const dy = seg.to.y - seg.from.y;
        const proj = Math.max(
          2,
          Math.min(len - 2, ((targetPoint.x - seg.from.x) * dx + (targetPoint.y - seg.from.y) * dy) / len),
        );
        const pt = interpolateOnLine(seg.from, seg.to, proj, len);
        if (dist2D(pt, seg.from) >= 1.5 && dist2D(pt, seg.to) >= 1.5) {
          consider(i, proj, pt);
        }
      }
    } else if (isArcSegment(seg)) {
      const len = computeSegmentLength(seg);
      if (len >= 20) {
        const proj = projectPointOntoArc(seg, targetPoint);
        if (proj && proj.offset >= MIN_ARC_SPLIT_MM && proj.offset <= len - MIN_ARC_SPLIT_MM) {
          const splitCheck = splitArcSegment(seg, proj.u);
          if (splitCheck) {
            consider(i, proj.offset, splitCheck.splitPoint);
          }
        }
      }
    }
  }

  return best;
}

/**
 * Đặt lại điểm bắt đầu cắt cho biên ngoài chi tiết (hoặc cổ trổ/lỗ tyren khi role === 'hole').
 */
export function reanchorContourAtCleanG01(contour, targetPoint, extraMeta = {}) {
  if (!contour || !contour.isClosed || !contour.segments?.length) {
    return {
      ...contour,
      ...extraMeta,
      startPoint: clonePoint(contour.startPoint),
      endPoint: clonePoint(contour.endPoint),
      segments: contour.segments.map(cloneSegment),
    };
  }

  if (extraMeta.role === 'hole') {
    const holeCand = findNearestStartOnHole(contour, targetPoint);
    if (holeCand) {
      return buildRotatedClosedContour(contour, holeCand.segIndex, holeCand.offset, extraMeta);
    }
  }

  const candidate = findBestCleanStartOnContour(contour, targetPoint);
  if (candidate) {
    return buildRotatedClosedContour(contour, candidate.segIndex, candidate.offset, extraMeta);
  }

  const fallback = findNearestStartOnHole(contour, targetPoint);
  if (fallback) {
    return buildRotatedClosedContour(contour, fallback.segIndex, fallback.offset, extraMeta);
  }

  return {
    ...contour,
    ...extraMeta,
    startPoint: clonePoint(contour.startPoint),
    endPoint: clonePoint(contour.endPoint),
    segments: contour.segments.map(cloneSegment),
  };
}

/**
 * Hàm hỗ trợ giao diện (Chuột phải / Đúp chuột): tìm điểm bắt đầu hợp lệ gần tọa độ bấm nhất trên 1 chi tiết.
 */
export function findNearestStartPointOnPart(partItem, worldPoint) {
  if (!partItem?.contour) return null;
  const cand = findBestCleanStartOnContour(partItem.contour, worldPoint);
  if (cand) return cand.point;
  const fallback = findNearestStartOnHole(partItem.contour, worldPoint);
  return fallback ? fallback.point : clonePoint(partItem.contour.startPoint);
}

/**
 * Thu thập tập điểm mở cắt ứng viên đại diện trên 1 chi tiết (gồm G01 sạch + đỉnh & thân cung G02/G03).
 */
function collectDiscreteStartCandidates(contour, extraTargetPoints = []) {
  const segs = contour.segments;
  const n = segs.length;
  const raw = [];

  for (let i = 0; i < n; i += 1) {
    const seg = segs[i];
    if (isArcSegment(seg)) {
      raw.push({ segIndex: i, offset: 0, point: clonePoint(seg.from) });
      const nextIdx = (i + 1) % n;
      raw.push({ segIndex: nextIdx, offset: 0, point: clonePoint(segs[nextIdx].from) });

      const arcLen = computeSegmentLength(seg);
      if (arcLen >= MIN_CLEAN_G01) {
        const samples = Math.min(6, Math.max(1, Math.floor(arcLen / 180)));
        for (let k = 1; k <= samples; k += 1) {
          const u = k / (samples + 1);
          const sp = splitArcSegment(seg, u);
          if (sp) {
            raw.push({ segIndex: i, offset: arcLen * u, point: sp.splitPoint });
          }
        }
      }
      continue;
    }

    if (!isCleanStraightSegment(seg, MIN_CLEAN_G01)) continue;
    const len = computeSegmentLength(seg);
    const prevAllowed =
      isCleanStraightSegment(segs[(i - 1 + n) % n], MIN_CLEAN_G01) ||
      isArcSegment(segs[(i - 1 + n) % n]);

    if (prevAllowed) {
      raw.push({ segIndex: i, offset: 0, point: clonePoint(seg.from) });
    }
    const midPt = interpolateOnLine(seg.from, seg.to, len / 2, len);
    if (dist2D(midPt, seg.from) >= 2 && dist2D(midPt, seg.to) >= 2) {
      raw.push({ segIndex: i, offset: len / 2, point: midPt });
    }
    if (len >= 40) {
      const inset = Math.min(8, len * 0.15);
      const p1 = interpolateOnLine(seg.from, seg.to, inset, len);
      const p2 = interpolateOnLine(seg.from, seg.to, len - inset, len);
      if (dist2D(p1, seg.from) >= 2 && dist2D(p1, seg.to) >= 2) {
        raw.push({ segIndex: i, offset: inset, point: p1 });
      }
      if (dist2D(p2, seg.from) >= 2 && dist2D(p2, seg.to) >= 2) {
        raw.push({ segIndex: i, offset: len - inset, point: p2 });
      }
    }
  }

  for (const target of extraTargetPoints) {
    const c = findBestCleanStartOnContour(contour, target);
    if (c) raw.push({ segIndex: c.segIndex, offset: c.offset, point: c.point });
  }

  const deduped = [];
  for (const c of raw) {
    if (!deduped.some((ex) => dist2D(ex.point, c.point) < 10)) {
      deduped.push(c);
    }
  }
  return deduped.length > 0 ? deduped : [{ segIndex: 0, offset: 0, point: clonePoint(segs[0].from) }];
}

/**
 * Thu thập danh sách điểm tách sạch trên 1 contour khép kín (hỗ trợ cả G01 >= 15 mm và cung G02/G03).
 */
function collectCleanSplitPoints(contour, { targetX = null, targetY = null } = {}) {
  const segs = contour.segments;
  const n = segs.length;
  const points = [];

  for (let i = 0; i < n; i += 1) {
    const seg = segs[i];
    if (isArcSegment(seg)) {
      points.push({ segIndex: i, offset: 0, point: clonePoint(seg.from) });
      const nextIdx = (i + 1) % n;
      points.push({ segIndex: nextIdx, offset: 0, point: clonePoint(segs[nextIdx].from) });

      const arcLen = computeSegmentLength(seg);
      if (arcLen >= MIN_CLEAN_G01) {
        for (const u of [0.25, 0.5, 0.75]) {
          const sp = splitArcSegment(seg, u);
          if (sp) {
            points.push({ segIndex: i, offset: arcLen * u, point: sp.splitPoint });
          }
        }
      }
      continue;
    }
    if (!isCleanStraightSegment(seg, MIN_CLEAN_G01)) continue;
    const len = computeSegmentLength(seg);
    const prevAllowed =
      isCleanStraightSegment(segs[(i - 1 + n) % n], MIN_CLEAN_G01) ||
      isArcSegment(segs[(i - 1 + n) % n]);

    if (prevAllowed) {
      points.push({ segIndex: i, offset: 0, point: clonePoint(seg.from) });
    }
    const midPt = interpolateOnLine(seg.from, seg.to, len / 2, len);
    if (dist2D(midPt, seg.from) >= 2 && dist2D(midPt, seg.to) >= 2) {
      points.push({ segIndex: i, offset: len / 2, point: midPt });
    }
    if (len >= 45) {
      const inset = Math.min(12, len * 0.2);
      const p1 = interpolateOnLine(seg.from, seg.to, inset, len);
      const p2 = interpolateOnLine(seg.from, seg.to, len - inset, len);
      if (dist2D(p1, seg.from) >= 2 && dist2D(p1, seg.to) >= 2) {
        points.push({ segIndex: i, offset: inset, point: p1 });
      }
      if (dist2D(p2, seg.from) >= 2 && dist2D(p2, seg.to) >= 2) {
        points.push({ segIndex: i, offset: len - inset, point: p2 });
      }
    }
    if (targetY !== null) {
      const dy = seg.to.y - seg.from.y;
      if (Math.abs(dy) >= 10) {
        const t = (targetY - seg.from.y) / dy;
        const off = t * len;
        if (off >= 4 && off <= len - 4) {
          const pt = interpolateOnLine(seg.from, seg.to, off, len);
          if (dist2D(pt, seg.from) >= 2.5 && dist2D(pt, seg.to) >= 2.5) {
            points.push({ segIndex: i, offset: off, point: pt });
          }
        }
      }
    }
    if (targetX !== null) {
      const dx = seg.to.x - seg.from.x;
      if (Math.abs(dx) >= 10) {
        const t = (targetX - seg.from.x) / dx;
        const off = t * len;
        if (off >= 4 && off <= len - 4) {
          const pt = interpolateOnLine(seg.from, seg.to, off, len);
          if (dist2D(pt, seg.from) >= 2.5 && dist2D(pt, seg.to) >= 2.5) {
            points.push({ segIndex: i, offset: off, point: pt });
          }
        }
      }
    }
  }

  return points;
}

/**
 * Tách 1 contour khép kín thành 2 nửa hở tại 2 điểm tách sạch (G01 >= 15 mm hoặc cung tròn G02/G03).
 */
function splitContourIntoTwoCleanHalves(partItem, axis = 'y', alignCoord = null) {
  const contour = partItem.contour;
  if (!contour.isClosed || contour.segments.length < 4) return null;

  const desiredX =
    axis === 'y' ? (alignCoord ?? (partItem.bounds.minX + partItem.bounds.maxX) / 2) : null;
  const desiredY =
    axis === 'x' ? (alignCoord ?? (partItem.bounds.minY + partItem.bounds.maxY) / 2) : null;

  const candidates = collectCleanSplitPoints(contour, {
    targetX: desiredX,
    targetY: desiredY,
  });
  if (candidates.length < 2) return null;

  const span = axis === 'x' ? partItem.bounds.width : partItem.bounds.height;
  const minPrimarySpan = Math.max(80, span * 0.35);

  let bestPair = null;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (let a = 0; a < candidates.length; a += 1) {
    for (let b = a + 1; b < candidates.length; b += 1) {
      const ca = candidates[a];
      const cb = candidates[b];
      if (ca.segIndex === cb.segIndex && Math.abs(ca.offset - cb.offset) < MIN_CLEAN_G01) {
        continue;
      }

      const dx = Math.abs(ca.point.x - cb.point.x);
      const dy = Math.abs(ca.point.y - cb.point.y);
      const primary = axis === 'x' ? dx : dy;
      const secondary = axis === 'x' ? dy : dx;
      if (primary < minPrimarySpan) continue;

      const alignErr =
        axis === 'x'
          ? Math.abs((ca.point.y + cb.point.y) / 2 - desiredY)
          : Math.abs((ca.point.x + cb.point.x) / 2 - desiredX);

      const score = primary * 2.2 - secondary * 3.5 - alignErr * 1.1;
      if (score > bestScore) {
        bestScore = score;
        bestPair = [ca, cb];
      }
    }
  }

  if (!bestPair) return null;

  const [pA, pB] =
    bestPair[0].segIndex < bestPair[1].segIndex ||
    (bestPair[0].segIndex === bestPair[1].segIndex && bestPair[0].offset < bestPair[1].offset)
      ? [bestPair[0], bestPair[1]]
      : [bestPair[1], bestPair[0]];

  const rotated = buildRotatedClosedContour(contour, pA.segIndex, pA.offset);
  const rSegs = rotated.segments;

  let splitIdx = -1;
  let splitOffset = 0;
  let splitIsArc = false;
  let splitArcU = 0;
  let bestErr = Number.POSITIVE_INFINITY;

  for (let i = 1; i < rSegs.length; i += 1) {
    const seg = rSegs[i];
    const errVertex = dist2D(seg.from, pB.point);
    if (errVertex < 0.8 && errVertex < bestErr) {
      bestErr = errVertex;
      splitIdx = i;
      splitOffset = 0;
      splitIsArc = false;
    }

    if (isArcSegment(seg)) {
      const proj = projectPointOntoArc(seg, pB.point);
      if (proj && proj.distance < 0.8 && proj.distance < bestErr) {
        bestErr = proj.distance;
        splitIdx = i;
        splitOffset = proj.offset;
        splitIsArc = true;
        splitArcU = proj.u;
      }
      continue;
    }

    const len = computeSegmentLength(seg);
    if (len < MIN_CLEAN_G01 - EPS) continue;

    const dx = seg.to.x - seg.from.x;
    const dy = seg.to.y - seg.from.y;
    const proj = Math.max(
      0,
      Math.min(len, ((pB.point.x - seg.from.x) * dx + (pB.point.y - seg.from.y) * dy) / len),
    );
    const closest = interpolateOnLine(seg.from, seg.to, proj, len);
    const err = dist2D(closest, pB.point);

    if (err < 0.8 && err < bestErr) {
      bestErr = err;
      splitIdx = i;
      splitOffset = proj;
      splitIsArc = false;
    }
  }

  if (splitIdx === -1) return null;

  const targetSeg = rSegs[splitIdx];
  const targetLen = computeSegmentLength(targetSeg);
  let chain1Segs;
  let chain2Segs;

  if (splitIsArc && isArcSegment(targetSeg)) {
    const sp = splitArcSegment(targetSeg, splitArcU);
    if (sp) {
      chain1Segs = [...rSegs.slice(0, splitIdx).map(cloneSegment), ...sp.firstSegments];
      chain2Segs = [...sp.secondSegments, ...rSegs.slice(splitIdx + 1).map(cloneSegment)];
    } else if (splitArcU >= 0.5) {
      chain1Segs = rSegs.slice(0, splitIdx + 1).map(cloneSegment);
      chain2Segs = rSegs.slice(splitIdx + 1).map(cloneSegment);
    } else {
      chain1Segs = rSegs.slice(0, splitIdx).map(cloneSegment);
      chain2Segs = rSegs.slice(splitIdx).map(cloneSegment);
    }
  } else if (splitOffset <= MIN_SPLIT_FRAGMENT_MM || isArcSegment(targetSeg)) {
    chain1Segs = rSegs.slice(0, splitIdx).map(cloneSegment);
    chain2Segs = rSegs.slice(splitIdx).map(cloneSegment);
  } else if (splitOffset >= targetLen - MIN_SPLIT_FRAGMENT_MM) {
    chain1Segs = rSegs.slice(0, splitIdx + 1).map(cloneSegment);
    chain2Segs = rSegs.slice(splitIdx + 1).map(cloneSegment);
  } else {
    const pt = interpolateOnLine(targetSeg.from, targetSeg.to, splitOffset, targetLen);
    chain1Segs = [
      ...rSegs.slice(0, splitIdx).map(cloneSegment),
      { type: 'G01', from: clonePoint(targetSeg.from), to: pt },
    ];
    chain2Segs = [
      { type: 'G01', from: pt, to: clonePoint(targetSeg.to) },
      ...rSegs.slice(splitIdx + 1).map(cloneSegment),
    ];
  }

  if (chain1Segs.length === 0 || chain2Segs.length === 0) {
    return null;
  }

  return [
    {
      partId: partItem.id,
      partMinX: partItem.bounds.minX,
      role: 'part',
      startPoint: clonePoint(chain1Segs[0].from),
      endPoint: clonePoint(chain1Segs[chain1Segs.length - 1].to),
      segments: chain1Segs,
      isClosed: false,
      isSplitChain: true,
    },
    {
      partId: partItem.id,
      partMinX: partItem.bounds.minX,
      role: 'part',
      startPoint: clonePoint(chain2Segs[0].from),
      endPoint: clonePoint(chain2Segs[chain2Segs.length - 1].to),
      segments: chain2Segs,
      isClosed: false,
      isSplitChain: true,
    },
  ];
}

// ============================================================================
// GAP GIỮ PHÔI (LỌC X <= 50 mm HOẶC CẢ 2 CHIỀU <= 200 mm, RIÊNG TỪNG FILE)
// ============================================================================

/**
 * Tự động lọc các chi tiết nhỏ cần Gap giữ phôi theo khung bao vuông chi tiết:
 * - Chiều dài trục X <= smallPartMaxXMm (mặc định 50 mm)
 * - HOẶC cả 2 chiều X và Y đều <= smallPartBothMaxMm (mặc định 200 mm).
 */
export function detectSmallPartIds(classifiedContours, optionsOrMaxX = {}) {
  const defaults = CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS;
  const maxXMm =
    typeof optionsOrMaxX === 'number'
      ? optionsOrMaxX
      : (optionsOrMaxX?.smallPartMaxXMm ?? defaults.AUTO_MAX_X_MM);
  const bothMaxMm =
    typeof optionsOrMaxX === 'number'
      ? defaults.AUTO_BOTH_MAX_MM
      : (optionsOrMaxX?.smallPartBothMaxMm ??
        optionsOrMaxX?.smallPartBothLtMm ??
        defaults.AUTO_BOTH_MAX_MM);

  const minAreaMm2 = defaults.MIN_PART_AREA_MM2 ?? 25;
  const minSpanMm = defaults.MIN_PART_SPAN_MM ?? 1.0;

  const ids = new Set();
  if (!Array.isArray(classifiedContours)) return ids;

  for (const item of classifiedContours) {
    if (item.role !== 'part') continue;
    // Bỏ qua đường hở hoặc nét thẳng/dẹt diện tích ≈ 0 (tuyệt đối không tự bật Gap giữ phôi)
    if (item.isClosedStrict === false || (item.isClosedStrict === undefined && item.contour?.isClosed === false)) {
      continue;
    }
    const widthX = item.bounds.width;
    const heightY = item.bounds.height;
    if (Math.min(widthX, heightY) < minSpanMm - EPS) continue;
    if (typeof item.area === 'number' && item.area < minAreaMm2 - EPS) continue;

    const matchXRule = widthX <= maxXMm + EPS;
    const matchBothRule = widthX <= bothMaxMm + EPS && heightY <= bothMaxMm + EPS;
    if (matchXRule || matchBothRule) {
      ids.add(item.id);
    }
  }

  return ids;
}

/**
 * Tổng hợp tập chi tiết đang bật "Gap giữ phôi" (công tắc riêng từng file + ghi đè chuột phải/đúp chuột).
 * - Khi microJointEnabled = true: tự lọc theo ngưỡng + áp dụng overrides.
 * - Khi microJointEnabled = false: vẫn tôn trọng các phôi người dùng chủ động bật thủ công (overrides[id] === true).
 */
export function resolveActiveMicroJointIds(validation, options = {}) {
  const defaults = CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS;
  const enabled = options.microJointEnabled ?? defaults.ENABLED;
  if (!validation) return new Set();

  const overrides = options.microJointOverrides || {};
  const autoIds = enabled
    ? detectSmallPartIds(validation.classifiedContours, {
        smallPartMaxXMm: options.smallPartMaxXMm ?? defaults.AUTO_MAX_X_MM,
        smallPartBothMaxMm:
          options.smallPartBothMaxMm ?? options.smallPartBothLtMm ?? defaults.AUTO_BOTH_MAX_MM,
      })
    : new Set();

  const active = new Set();
  for (const part of validation.parts) {
    if (Object.prototype.hasOwnProperty.call(overrides, part.id)) {
      if (overrides[part.id]) active.add(part.id);
    } else if (autoIds.has(part.id)) {
      active.add(part.id);
    }
  }

  return active;
}

/**
 * Tổng hợp tập chi tiết được phép tham gia "Cắt nối cầu" (công tắc chung của tấm + ghi đè từng phôi).
 * - overrides[id] === false: cấm nối cầu trên phôi này.
 * - overrides[id] === true: bật nối cầu riêng cho phôi này kể cả khi công tắc chung đang tắt.
 * - Phôi đang bật Gap giữ phôi vẫn luôn bị loại ở bước ghép cầu nối theo Rào chắn #5.
 */
export function resolveActiveBridgePartIds(validation, options = {}) {
  const enabled = options.bridgeCutEnabled ?? CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.ENABLED;
  if (!validation) return new Set();

  const overrides = options.bridgeCutOverrides || {};
  const active = new Set();
  for (const part of validation.parts) {
    if (Object.prototype.hasOwnProperty.call(overrides, part.id)) {
      if (overrides[part.id]) active.add(part.id);
    } else if (enabled) {
      active.add(part.id);
    }
  }

  return active;
}

/**
 * Tính các chỉ số quãng đường của 1 chương trình CNC (không tính đoạn về gốc).
 */
export function computeProgramMetrics(programOrContours) {
  const contours = Array.isArray(programOrContours)
    ? programOrContours
    : programOrContours?.contours ?? [];

  let pos = { x: 0, y: 0 };
  let rapidDistance = 0;
  let cutDistance = 0;
  let bridgeDistance = 0;
  let pierceCount = 0;

  for (const contour of contours) {
    if (!contour?.segments?.length) continue;
    const start = contour.startPoint ?? contour.segments[0].from;
    rapidDistance += dist2D(pos, start);
    pierceCount += 1;

    for (const seg of contour.segments) {
      const len = computeSegmentLength(seg);
      cutDistance += len;
      if (seg.isBridge) bridgeDistance += len;
    }

    const lastSeg = contour.segments[contour.segments.length - 1];
    pos = contour.endPoint ?? lastSeg.to;
  }

  const totalDistance = rapidDistance + cutDistance;

  return {
    rapidDistance: Number(rapidDistance.toFixed(1)),
    cutDistance: Number(cutDistance.toFixed(1)),
    bridgeDistance: Number(bridgeDistance.toFixed(1)),
    totalDistance: Number(totalDistance.toFixed(1)),
    pierceCount,
    contourCount: contours.length,
  };
}

// ============================================================================
// CÂY SẢN XUẤT ĐA TẦNG (CẤP 0 -> 1 -> 2 -> 3), ĐƯỜNG CHIA & 2 CHẾ ĐỘ LỖ TRỔ
// ============================================================================

function normalizeHoleCutMode(options = {}) {
  if (
    options.holeCutMode === HOLE_CUT_MODES.BEFORE ||
    options.holeCutMode === HOLE_CUT_MODES.AFTER
  ) {
    return options.holeCutMode;
  }
  if (typeof options.holesFirst === 'boolean') {
    return options.holesFirst ? HOLE_CUT_MODES.BEFORE : HOLE_CUT_MODES.AFTER;
  }
  return CNC_GUARDRAILS.HOLE_CUT_DEFAULTS.MODE;
}

/**
 * Xây cây sản xuất từ kết quả validateSheet:
 * - Gốc là các chi tiết Cấp 0 (nestingLevel === 0, role === 'part')
 * - Mỗi nút part mang: dividers (internal_divider con trực tiếp) và holes (lỗ con trực tiếp)
 * - Mỗi hole mang: nestedParts (các phôi Cấp 2 lồng trong lỗ đó, đệ quy đầy đủ)
 */
function buildProductionTree(validation) {
  const byId = new Map(validation.classifiedContours.map((c) => [c.id, c]));
  const dividersByParent = new Map();
  const holesByParent = new Map();
  const nestedPartsByHole = new Map();

  for (const d of validation.dividers || []) {
    const list = dividersByParent.get(d.parentId) ?? [];
    list.push(d);
    dividersByParent.set(d.parentId, list);
  }
  for (const h of validation.holes || []) {
    const list = holesByParent.get(h.parentId) ?? [];
    list.push(h);
    holesByParent.set(h.parentId, list);
  }
  for (const p of validation.parts || []) {
    if (p.nestingLevel >= 2 && p.parentId !== null) {
      const list = nestedPartsByHole.get(p.parentId) ?? [];
      list.push(p);
      nestedPartsByHole.set(p.parentId, list);
    }
  }

  const buildPartNode = (partItem, rootMinX) => {
    const childHoles = (holesByParent.get(partItem.id) ?? []).map((h) => ({
      item: h,
      rootMinX,
      dividers: dividersByParent.get(h.id) ?? [],
      nestedParts: (nestedPartsByHole.get(h.id) ?? []).map((np) =>
        buildPartNode(np, rootMinX),
      ),
    }));
    const childDividers = dividersByParent.get(partItem.id) ?? [];
    return {
      item: partItem,
      rootMinX,
      dividers: childDividers,
      holes: childHoles,
    };
  };

  const rootParts = (validation.parts || []).filter((p) => (p.nestingLevel ?? 0) === 0);
  const visitedIds = new Set();
  const markVisited = (node) => {
    visitedIds.add(node.item.id);
    for (const d of node.dividers) visitedIds.add(d.id);
    for (const h of node.holes) {
      visitedIds.add(h.item.id);
      for (const hd of h.dividers || []) visitedIds.add(hd.id);
      for (const np of h.nestedParts) markVisited(np);
    }
  };

  const roots = rootParts.map((rp) => {
    const node = buildPartNode(rp, rp.bounds.minX);
    markVisited(node);
    return node;
  });

  // Phòng vệ 0% bỏ sót: nếu có bất kỳ contour không phải rip_cut nào nằm ngoài cây gốc (ví dụ dữ liệu dị biệt)
  for (const item of validation.classifiedContours) {
    if (item.role === 'rip_cut' || visitedIds.has(item.id)) continue;
    const rootRef = byId.get(item.rootPartId) ?? item;
    roots.push({
      item,
      rootMinX: rootRef.bounds.minX,
      dividers: [],
      holes: [],
    });
    visitedIds.add(item.id);
  }

  return roots;
}

/**
 * Sắp xếp cắt danh sách đường chia dấu ngã (internal_divider) của 1 chi tiết:
 * luôn cho phép đảo chiều 2 đầu đường chia để chạy zíc-zắc ngắn nhất giữa các đường song song.
 */
function emitDividersForPart(dividers, startPos, nextTarget = null, rootMinX = 0) {
  if (!dividers || dividers.length === 0) {
    return { emitted: [], endPos: startPos };
  }

  const remaining = dividers.map((d) => ({
    item: d,
    start: clonePoint(d.contour.startPoint),
    end: clonePoint(d.contour.endPoint),
  }));
  const emitted = [];
  let pos = startPos;

  while (remaining.length > 0) {
    const isLast = remaining.length === 1;
    let bestIdx = 0;
    let bestRev = false;
    let bestScore = Number.POSITIVE_INFINITY;

    for (let i = 0; i < remaining.length; i += 1) {
      const r = remaining[i];
      const lookFwd = isLast && nextTarget ? dist2D(r.end, nextTarget) * 0.35 : 0;
      const lookRev = isLast && nextTarget ? dist2D(r.start, nextTarget) * 0.35 : 0;
      const scoreFwd = dist2D(pos, r.start) + lookFwd;
      const scoreRev = dist2D(pos, r.end) + lookRev;

      if (scoreFwd < bestScore) {
        bestScore = scoreFwd;
        bestIdx = i;
        bestRev = false;
      }
      if (scoreRev < bestScore) {
        bestScore = scoreRev;
        bestIdx = i;
        bestRev = true;
      }
    }

    const picked = remaining.splice(bestIdx, 1)[0];
    const segs = bestRev
      ? reverseSegments(picked.item.contour.segments)
      : picked.item.contour.segments.map(cloneSegment);
    const out = {
      id: picked.item.id,
      partId: picked.item.id,
      parentId: picked.item.parentId,
      partMinX: rootMinX,
      role: 'internal_divider',
      startPoint: clonePoint(segs[0].from),
      endPoint: clonePoint(segs[segs.length - 1].to),
      segments: segs,
      isClosed: false,
    };
    emitted.push(out);
    pos = out.endPoint;
  }

  return { emitted, endPos: pos };
}

/**
 * Sắp xếp cắt danh sách lỗ (kèm phôi lồng Cấp 2 và nét nội bộ bên trong từng lỗ):
 * Bất biến vật lý: mọi phôi Cấp 2 & nét bán kính nằm trong lỗ LUÔN cắt trước lỗ Cấp 1 bao quanh nó!
 */
function emitHoleNodes(holeNodes, startPos, ctx) {
  if (!holeNodes || holeNodes.length === 0) {
    return { emitted: [], endPos: startPos };
  }

  const remaining = [...holeNodes];
  const emitted = [];
  let pos = startPos;

  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestDist = Number.POSITIVE_INFINITY;

    for (let i = 0; i < remaining.length; i += 1) {
      const hNode = remaining[i];
      const entryItem =
        hNode.nestedParts.length > 0 ? hNode.nestedParts[0].item : hNode.item;
      const cand =
        entryItem.role === 'hole'
          ? findNearestStartOnHole(entryItem.contour, pos)
          : findBestCleanStartOnContour(entryItem.contour, pos);
      const d = cand ? cand.distance : dist2D(pos, entryItem.contour.startPoint);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }

    const chosen = remaining.splice(bestIdx, 1)[0];

    // 1. BẮT BUỘC cắt toàn bộ chi tiết Cấp 2 lồng trong lỗ này TRƯỚC khi cắt lỗ bao quanh
    if (chosen.nestedParts.length > 0) {
      const nestedRem = [...chosen.nestedParts];
      while (nestedRem.length > 0) {
        let nIdx = 0;
        let nDist = Number.POSITIVE_INFINITY;
        for (let k = 0; k < nestedRem.length; k += 1) {
          const cand = findBestCleanStartOnContour(nestedRem[k].item.contour, pos);
          const d = cand ? cand.distance : dist2D(pos, nestedRem[k].item.contour.startPoint);
          if (d < nDist) {
            nDist = d;
            nIdx = k;
          }
        }
        const npNode = nestedRem.splice(nIdx, 1)[0];
        const res = emitPartNode(npNode, pos, null, ctx);
        emitted.push(...res.emitted);
        pos = res.endPos;
      }
    }

    // 1b. BẮT BUỘC cắt toàn bộ nét bán kính / đường nội bộ nằm lọt trong lỗ này TRƯỚC khi cắt biên lỗ
    if (chosen.dividers?.length > 0) {
      const holeEntry =
        findNearestStartOnHole(chosen.item.contour, pos)?.point ?? chosen.item.contour.startPoint;
      const divRes = emitDividersForPart(
        chosen.dividers,
        pos,
        holeEntry,
        chosen.rootMinX ?? chosen.item.bounds.minX,
      );
      emitted.push(...divRes.emitted);
      pos = divRes.endPos;
    }

    // 2. Sau đó cắt lỗ Cấp 1 (hoặc Cấp 3)
    const anchoredHole = reanchorContourAtCleanG01(chosen.item.contour, pos, {
      partId: chosen.item.id,
      parentId: chosen.item.parentId,
      partMinX: chosen.item.bounds.minX,
      role: 'hole',
    });
    emitted.push(anchoredHole);
    pos = anchoredHole.endPoint;
  }

  return { emitted, endPos: pos };
}

function anchorItemWithCustom(item, fallbackTarget, customStartPoints = {}, rootMinX = null) {
  const pinned = item.role === 'part' ? customStartPoints[item.id] : null;
  return reanchorContourAtCleanG01(item.contour, pinned ?? fallbackTarget, {
    partId: item.id,
    parentId: item.parentId,
    nestingLevel: item.nestingLevel ?? 0,
    isNestedPart: Boolean(item.isNestedPart),
    partMinX: rootMinX ?? item.bounds.minX,
    role: item.role,
    applyGapAtEnd: item.role === 'part',
    hasCustomStart: Boolean(pinned),
  });
}

function measureSequenceRapid(contours, startPos, nextTarget = null) {
  let pos = startPos;
  let rapid = 0;
  for (const c of contours) {
    rapid += dist2D(pos, c.startPoint);
    pos = c.endPoint;
  }
  if (nextTarget) {
    rapid += dist2D(pos, nextTarget);
  }
  return rapid;
}

/**
 * Phát chuỗi contour hoàn chỉnh cho 1 nút chi tiết (gồm dividers + holes + biên ngoài part)
 * theo đúng 2 chế độ cắt lỗ trổ ('before' | 'after'):
 * - Đường chia dấu ngã (dividers) LUÔN cắt trước biên ngoài ở cả 2 chế độ.
 * - Phôi Cấp 2 lồng trong lỗ LUÔN cắt trước lỗ Cấp 1 bao quanh nó.
 */
function emitPartNode(node, startPos, nextTarget, ctx, forcedPartContour = null) {
  const { holeCutMode, customStartPoints } = ctx;
  const cutHolesBefore = holeCutMode !== HOLE_CUT_MODES.AFTER;
  const emitted = [];
  let pos = startPos;

  // 1. Đường chia dấu ngã LUÔN cắt trước biên ngoài khung cha
  if (node.dividers.length > 0) {
    const divRes = emitDividersForPart(
      node.dividers,
      pos,
      forcedPartContour ? forcedPartContour.startPoint : nextTarget,
      node.rootMinX,
    );
    emitted.push(...divRes.emitted);
    pos = divRes.endPos;
  }

  // 2. Các lỗ cắt trước biên ngoài (chế độ Trước)
  if (cutHolesBefore && node.holes.length > 0) {
    const hRes = emitHoleNodes(node.holes, pos, ctx);
    emitted.push(...hRes.emitted);
    pos = hRes.endPos;
  }

  // 3. Biên ngoài chi tiết
  const partContour =
    forcedPartContour ??
    anchorItemWithCustom(node.item, pos, customStartPoints, node.rootMinX);
  emitted.push(partContour);
  pos = partContour.endPoint;

  // 4. Các lỗ cắt sau biên ngoài (chế độ Sau)
  if (!cutHolesBefore && node.holes.length > 0) {
    const hRes = emitHoleNodes(node.holes, pos, ctx);
    emitted.push(...hRes.emitted);
    pos = hRes.endPos;
  }

  return { emitted, endPos: pos };
}

function computeOriginBestCleanDist(contour) {
  if (!contour) return Number.POSITIVE_INFINITY;
  const best = findBestCleanStartOnContour(contour, ORIGIN_POINT);
  if (best) return best.distance;
  return dist2D(ORIGIN_POINT, contour.startPoint);
}

/**
 * Tinh chỉnh điểm mở cắt cho chuỗi contour khép kín (bỏ qua chi tiết đã ghim điểm bắt đầu,
 * có Gap giữ phôi, đã nối cầu hoặc tách nửa). Khi lockFirstNearOrigin = true, khóa điểm hạ tia
 * đầu tiên bám gần gốc (0,0) trong trần +180 mm và phá vỡ bất đẳng thức tam giác.
 */
function refineClosedAnchors(
  orderedContours,
  initialStartPos,
  endTargetPos,
  customStartPoints = {},
  options = {},
) {
  if (orderedContours.length === 0) return orderedContours;
  const lockFirstNearOrigin = Boolean(options.lockFirstNearOrigin);
  const result = orderedContours.map((c) => ({ ...c }));

  for (let pass = 0; pass < 3; pass += 1) {
    for (let i = 0; i < result.length; i += 1) {
      const c = result[i];
      if (
        c.role !== 'part' ||
        !c.isClosed ||
        c.hasCustomStart ||
        c.hasMicroJoint ||
        c.isSplitChain ||
        c.hasLeadInBridge ||
        (c.bridgedPartIds?.length ?? 0) > 1 ||
        customStartPoints[c.partId]
      ) {
        continue;
      }

      const prevPt = i === 0 ? initialStartPos : result[i - 1].endPoint;
      const nextPt = i === result.length - 1 ? endTargetPos : result[i + 1].startPoint;
      const guardOrigin = i === 0 && lockFirstNearOrigin;
      const originBest = guardOrigin ? findBestCleanStartOnContour(c, ORIGIN_POINT) : null;
      const maxOriginDist = guardOrigin
        ? (originBest ? originBest.distance : dist2D(ORIGIN_POINT, c.startPoint)) +
          FIRST_PIERCE_MAX_EXTRA_ORIGIN_MM
        : Number.POSITIVE_INFINITY;

      const probes = [
        prevPt,
        nextPt,
        { x: (prevPt.x + nextPt.x) / 2, y: (prevPt.y + nextPt.y) / 2 },
        { x: prevPt.x * 0.75 + nextPt.x * 0.25, y: prevPt.y * 0.75 + nextPt.y * 0.25 },
        { x: prevPt.x * 0.25 + nextPt.x * 0.75, y: prevPt.y * 0.25 + nextPt.y * 0.75 },
      ];
      if (guardOrigin) {
        probes.unshift(ORIGIN_POINT);
        if (originBest?.point) probes.unshift(originBest.point);
      }

      const scoreOf = (cand) =>
        (guardOrigin ? 1 + FIRST_PIERCE_ORIGIN_WEIGHT : 1) * dist2D(prevPt, cand.startPoint) +
        dist2D(cand.endPoint, nextPt);

      let bestContour = c;
      let bestCost =
        guardOrigin && dist2D(ORIGIN_POINT, c.startPoint) > maxOriginDist + 0.1
          ? Number.POSITIVE_INFINITY
          : scoreOf(c);

      for (const probe of probes) {
        const candidate = reanchorContourAtCleanG01(c, probe, {
          partId: c.partId,
          parentId: c.parentId,
          nestingLevel: c.nestingLevel,
          isNestedPart: c.isNestedPart,
          partMinX: c.partMinX,
          role: c.role,
          applyGapAtEnd: c.applyGapAtEnd,
        });
        if (guardOrigin && dist2D(ORIGIN_POINT, candidate.startPoint) > maxOriginDist + 0.1) {
          continue;
        }
        const cost = scoreOf(candidate);
        if (cost < bestCost - 0.1) {
          bestCost = cost;
          bestContour = candidate;
        }
      }

      result[i] = bestContour;
    }
  }

  return result;
}

/**
 * Chia danh sách nút Cấp 0 thành các nhóm có cùng X_min (sai số <= 0.15 mm) sắp tăng dần X_min.
 */
function groupNodesByExactMinX(nodes) {
  const sorted = [...nodes].sort((a, b) => {
    if (Math.abs(a.rootMinX - b.rootMinX) > SAFE_CUT_X_TIE_TOL_MM) {
      return a.rootMinX - b.rootMinX;
    }
    return a.item.bounds.minY - b.item.bounds.minY;
  });

  const groups = [];
  for (const node of sorted) {
    const last = groups[groups.length - 1];
    if (last && Math.abs(node.rootMinX - last.minX) <= SAFE_CUT_X_TIE_TOL_MM) {
      last.nodes.push(node);
    } else {
      groups.push({ minX: node.rootMinX, nodes: [node] });
    }
  }
  return groups;
}

/**
 * Tìm cặp điểm gần nhất (<= maxDist) giữa các cặp chi tiết kề nhau để bơm vào tập ứng viên DP
 * (giúp bộ tối ưu mở khóa đúng điểm khe 4–6 mm nằm trên thân cung R707 / R2278.9).
 */
function buildNearbyGapHintPoints(rootNodes, maxHintDistMm = 30) {
  const hintsById = new Map();
  if (rootNodes.length > 60) return hintsById; // Với tấm cực dày (>60 phôi) đã có nhiều điểm mẫu sẵn

  const sampled = rootNodes.map((n) => ({
    id: n.item.id,
    bounds: n.item.bounds,
    pts: sampleContourPoints(n.item.contour, 12),
  }));

  for (let i = 0; i < sampled.length; i += 1) {
    for (let j = i + 1; j < sampled.length; j += 1) {
      const a = sampled[i];
      const b = sampled[j];
      if (
        a.bounds.maxX + maxHintDistMm < b.bounds.minX ||
        b.bounds.maxX + maxHintDistMm < a.bounds.minX ||
        a.bounds.maxY + maxHintDistMm < b.bounds.minY ||
        b.bounds.maxY + maxHintDistMm < a.bounds.minY
      ) {
        continue;
      }

      let minD = Number.POSITIVE_INFINITY;
      let bestA = null;
      let bestB = null;
      for (const pa of a.pts) {
        for (const pb of b.pts) {
          const d = dist2D(pa, pb);
          if (d < minD) {
            minD = d;
            bestA = pa;
            bestB = pb;
          }
        }
      }

      if (minD <= maxHintDistMm && bestA && bestB) {
        const listA = hintsById.get(a.id) ?? [];
        listA.push(bestA);
        hintsById.set(a.id, listA);

        const listB = hintsById.get(b.id) ?? [];
        listB.push(bestB);
        hintsById.set(b.id, listB);
      }
    }
  }

  return hintsById;
}

// ============================================================================
// BỘ GIẢI TỐI ƯU DUY NHẤT (SAFE CUT = BẬT / TẮT + XẺ NỬA >= 150 mm/PIERCE)
// ============================================================================

function buildStageSplitOptions(sortedY, ctx) {
  const { customStartPoints } = ctx;
  const options = [];
  const canSplitAll = sortedY.every((n) => n.item.role === 'part' && n.item.contour.isClosed);
  if (!canSplitAll) return options;

  const bandMaxX = Math.max(...sortedY.map((n) => n.item.bounds.maxX));
  const bandMinX = Math.min(...sortedY.map((n) => n.item.bounds.minX));
  const bandMidX = (bandMinX + bandMaxX) / 2;

  for (const targetX of [bandMinX, bandMaxX, bandMidX]) {
    for (const goUpY of [true, false]) {
      const seq = goUpY ? sortedY : [...sortedY].reverse();
      const splitEntries = seq.map((node) => ({
        node,
        halves:
          customStartPoints[node.item.id] || node.dividers.length > 0
            ? null
            : splitContourIntoTwoCleanHalves(node.item, 'y', targetX),
      }));

      const splitPartCount = splitEntries.filter((e) => Boolean(e.halves)).length;
      if (splitPartCount === 0) continue;

      const contours = [];
      const cutCount = new Map();
      const deferredAfterHoles = [];
      let pos = null;

      for (const { node, halves } of splitEntries) {
        if (!halves) {
          const res = emitPartNode(node, pos ?? { x: targetX, y: node.item.bounds.minY }, null, ctx);
          contours.push(...res.emitted);
          pos = res.endPos;
          cutCount.set(node.item.id, 2);
          continue;
        }

        // Lỗ cắt trước hoặc sau cho chi tiết bị xẻ nửa
        const beforeHoles = ctx.holeCutMode !== HOLE_CUT_MODES.AFTER ? node.holes : [];
        const afterHoles = ctx.holeCutMode === HOLE_CUT_MODES.AFTER ? node.holes : [];
        if (beforeHoles.length > 0) {
          const hRes = emitHoleNodes(beforeHoles, pos ?? ORIGIN_POINT, ctx);
          contours.push(...hRes.emitted);
          pos = hRes.endPos;
        }
        if (afterHoles.length > 0) {
          deferredAfterHoles.push(...afterHoles);
        }

        const ch = halves[0];
        const fwdUp = ch.endPoint.y >= ch.startPoint.y;
        const segs = fwdUp !== goUpY ? reverseSegments(ch.segments) : ch.segments.map(cloneSegment);
        const out = {
          id: node.item.id,
          partId: node.item.id,
          partMinX: node.rootMinX,
          role: 'part',
          startPoint: clonePoint(segs[0].from),
          endPoint: clonePoint(segs[segs.length - 1].to),
          segments: segs,
          isClosed: false,
          isSplitChain: true,
          applyGapAtEnd: false,
        };
        contours.push(out);
        pos = out.endPoint;
        cutCount.set(node.item.id, 1);
      }

      for (let i = splitEntries.length - 1; i >= 0; i -= 1) {
        const { node, halves } = splitEntries[i];
        if (!halves || (cutCount.get(node.item.id) ?? 0) >= 2) continue;
        const ch = halves[1];
        const fwdUp = ch.endPoint.y >= ch.startPoint.y;
        const segs = fwdUp !== !goUpY ? reverseSegments(ch.segments) : ch.segments.map(cloneSegment);
        const out = {
          id: node.item.id,
          partId: node.item.id,
          partMinX: node.rootMinX,
          role: 'part',
          startPoint: clonePoint(segs[0].from),
          endPoint: clonePoint(segs[segs.length - 1].to),
          segments: segs,
          isClosed: false,
          isSplitChain: true,
          applyGapAtEnd: true,
        };
        contours.push(out);
        pos = out.endPoint;
      }

      if (deferredAfterHoles.length > 0) {
        const hRes = emitHoleNodes(deferredAfterHoles, pos ?? ORIGIN_POINT, ctx);
        contours.push(...hRes.emitted);
        pos = hRes.endPos;
      }

      if (contours.length > 0) {
        let internalCost = 0;
        for (let k = 1; k < contours.length; k += 1) {
          internalCost += dist2D(contours[k - 1].endPoint, contours[k].startPoint);
        }
        options.push({
          kind: 'multi',
          contours,
          entryPt: contours[0].startPoint,
          exitPt: contours[contours.length - 1].endPoint,
          internalCost,
          extraPierces: splitPartCount,
        });
      }
    }
  }

  return options;
}

/**
 * Tối ưu đường cắt khi BẬT "Cắt An Toàn" (khóa X_min không giảm <= 0.15 mm):
 * - Quy hoạch động toàn cục trên chuỗi nhóm X_min tăng dần.
 * - Mở khóa điểm bắt đầu trên G01 sạch + đỉnh/thân cung tròn G02/G03 + điểm khe lân cận.
 * - Nhóm >= 2 chi tiết cùng X_min: xét cả phương án cắt trọn vòng lẫn xẻ nửa theo cột Y,
 *   CHỈ chọn xẻ nửa khi tiết kiệm >= splitPenalty (mặc định 150 mm) / điểm bắt đầu tăng thêm.
 */
function optimizeSafeCutDP(rootNodes, ripCutItem, startPos, endTarget, ctx) {
  if (rootNodes.length === 0) return [];

  const groups = groupNodesByExactMinX(rootNodes);
  const gapHints = buildNearbyGapHintPoints(rootNodes, Math.max(25, ctx.bridgeMaxDistanceMm + 5));
  const splitPenalty = ctx.splitHalfMinSavingPerPierceMm;

  const stageOptions = groups.map((grp, stageIdx) => {
    const options = [];

    if (grp.nodes.length === 1) {
      const node = grp.nodes[0];
      const item = node.item;
      const pinned = item.role === 'part' ? ctx.customStartPoints[item.id] : null;
      const extraHints = [...(gapHints.get(item.id) ?? [])];
      if (stageIdx === 0 && !pinned) {
        extraHints.push(ORIGIN_POINT);
      }
      const cands = pinned
        ? [
            {
              segIndex: -1,
              offset: 0,
              point: findNearestStartPointOnPart(item, pinned) ?? pinned,
              isPinned: true,
            },
          ]
        : item.contour.isClosed
          ? collectDiscreteStartCandidates(item.contour, extraHints)
          : [{ segIndex: 0, offset: 0, point: clonePoint(item.contour.startPoint) }];

      const hasSubTasks = node.dividers.length > 0 || node.holes.length > 0;

      for (const cand of cands) {
        const partContour = cand.isPinned
          ? anchorItemWithCustom(item, cand.point, ctx.customStartPoints, node.rootMinX)
          : item.contour.isClosed
            ? buildRotatedClosedContour(item.contour, cand.segIndex, cand.offset, {
                partId: item.id,
                parentId: item.parentId,
                nestingLevel: item.nestingLevel ?? 0,
                isNestedPart: Boolean(item.isNestedPart),
                partMinX: node.rootMinX,
                role: item.role,
                applyGapAtEnd: item.role === 'part',
              })
            : {
                ...item.contour,
                partId: item.id,
                parentId: item.parentId,
                partMinX: node.rootMinX,
                role: item.role,
                startPoint: clonePoint(item.contour.startPoint),
                endPoint: clonePoint(item.contour.endPoint),
                segments: item.contour.segments.map(cloneSegment),
              };

        if (!hasSubTasks) {
          options.push({
            kind: 'single',
            node,
            partContour,
            entryPt: partContour.startPoint,
            exitPt: partContour.endPoint,
            internalCost: 0,
            extraPierces: 0,
          });
        } else {
          const preview = emitPartNode(
            node,
            stageIdx === 0 ? startPos : partContour.startPoint,
            null,
            ctx,
            partContour,
          );
          let internalCost = 0;
          for (let k = 1; k < preview.emitted.length; k += 1) {
            internalCost += dist2D(preview.emitted[k - 1].endPoint, preview.emitted[k].startPoint);
          }
          options.push({
            kind: 'single_with_sub',
            node,
            partContour,
            entryPt: preview.emitted[0].startPoint,
            exitPt: preview.emitted[preview.emitted.length - 1].endPoint,
            internalCost,
            extraPierces: 0,
          });
        }
      }
      return options;
    }

    // Nhóm có >= 2 chi tiết cùng X_min: xét cả phương án cắt trọn vòng & phương án xẻ nửa cột Y
    const sortedY = [...grp.nodes].sort((a, b) => a.item.bounds.minY - b.item.bounds.minY);

    // 1. Phương án cắt trọn vòng (Y tăng và Y giảm)
    for (const goUpY of [true, false]) {
      const seq = goUpY ? sortedY : [...sortedY].reverse();
      const probeStart = stageIdx === 0 && goUpY ? ORIGIN_POINT : { x: grp.minX, y: goUpY ? 0 : 1200 };
      const rawContours = [];
      let pos = probeStart;
      for (let i = 0; i < seq.length; i += 1) {
        const nextNode = seq[i + 1];
        const nextHint = nextNode
          ? {
              x: nextNode.item.bounds.minX,
              y: (nextNode.item.bounds.minY + nextNode.item.bounds.maxY) / 2,
            }
          : endTarget;
        const res = emitPartNode(seq[i], pos, nextHint, ctx);
        rawContours.push(...res.emitted);
        pos = res.endPos;
      }
      const contours = refineClosedAnchors(rawContours, probeStart, endTarget, ctx.customStartPoints, {
        lockFirstNearOrigin: stageIdx === 0 && goUpY,
      });
      if (contours.length > 0) {
        let internalCost = 0;
        for (let k = 1; k < contours.length; k += 1) {
          internalCost += dist2D(contours[k - 1].endPoint, contours[k].startPoint);
        }
        options.push({
          kind: 'multi',
          contours,
          entryPt: contours[0].startPoint,
          exitPt: contours[contours.length - 1].endPoint,
          internalCost,
          extraPierces: 0,
        });
      }
    }

    // 2. Phương án xẻ nửa theo cột Y (tính phạt splitPenalty * extraPierces trong DP!)
    const splitOpts = buildStageSplitOptions(sortedY, ctx);
    options.push(...splitOpts);

    return options;
  });

  const S = stageOptions.length;
  const dp = stageOptions.map((opts) => new Array(opts.length).fill(Number.POSITIVE_INFINITY));
  const parent = stageOptions.map((opts) => new Array(opts.length).fill(-1));

  const stage0HasCustomPin = groups[0].nodes.some((n) => Boolean(ctx.customStartPoints[n.item.id]));
  let minStage0OriginDist = Number.POSITIVE_INFINITY;
  for (let j = 0; j < stageOptions[0].length; j += 1) {
    const d0 = dist2D(startPos, stageOptions[0][j].entryPt);
    if (d0 < minStage0OriginDist) minStage0OriginDist = d0;
  }
  const maxStage0OriginDist = minStage0OriginDist + FIRST_PIERCE_MAX_EXTRA_ORIGIN_MM;

  for (let j = 0; j < stageOptions[0].length; j += 1) {
    const opt = stageOptions[0][j];
    const dOrigin = dist2D(startPos, opt.entryPt);
    let originPen = 0;
    if (!stage0HasCustomPin) {
      originPen =
        dOrigin > maxStage0OriginDist + 0.1
          ? 1e6 + dOrigin
          : FIRST_PIERCE_ORIGIN_WEIGHT * dOrigin;
    }
    dp[0][j] = dOrigin + originPen + opt.internalCost + splitPenalty * opt.extraPierces;
  }

  for (let s = 1; s < S; s += 1) {
    const prevOpts = stageOptions[s - 1];
    const currOpts = stageOptions[s];
    for (let j = 0; j < currOpts.length; j += 1) {
      const cOpt = currOpts[j];
      const pen = splitPenalty * cOpt.extraPierces;
      let bestVal = Number.POSITIVE_INFINITY;
      let bestPrev = 0;
      for (let i = 0; i < prevOpts.length; i += 1) {
        const cost = dp[s - 1][i] + dist2D(prevOpts[i].exitPt, cOpt.entryPt) + cOpt.internalCost + pen;
        if (cost < bestVal) {
          bestVal = cost;
          bestPrev = i;
        }
      }
      dp[s][j] = bestVal;
      parent[s][j] = bestPrev;
    }
  }

  const ripStartLow = ripCutItem
    ? {
        x: ripCutItem.contour.startPoint.x,
        y: Math.min(ripCutItem.contour.startPoint.y, ripCutItem.contour.endPoint.y),
      }
    : endTarget;
  const ripStartHigh = ripCutItem
    ? {
        x: ripCutItem.contour.startPoint.x,
        y: Math.max(ripCutItem.contour.startPoint.y, ripCutItem.contour.endPoint.y),
      }
    : endTarget;

  let bestLast = 0;
  let bestFinalCost = Number.POSITIVE_INFINITY;
  for (let j = 0; j < stageOptions[S - 1].length; j += 1) {
    const exitPt = stageOptions[S - 1][j].exitPt;
    const toRip = ripCutItem
      ? Math.min(dist2D(exitPt, ripStartLow), dist2D(exitPt, ripStartHigh))
      : 0;
    const total = dp[S - 1][j] + toRip;
    if (total < bestFinalCost) {
      bestFinalCost = total;
      bestLast = j;
    }
  }

  const chosenIdx = new Array(S);
  chosenIdx[S - 1] = bestLast;
  for (let s = S - 1; s > 0; s -= 1) {
    chosenIdx[s - 1] = parent[s][chosenIdx[s]];
  }

  const orderedContours = [];
  let pos = startPos;

  for (let s = 0; s < S; s += 1) {
    const opt = stageOptions[s][chosenIdx[s]];
    const nextStageOpt = s + 1 < S ? stageOptions[s + 1][chosenIdx[s + 1]] : null;
    const nextTarget = nextStageOpt ? nextStageOpt.entryPt : endTarget;

    if (opt.kind === 'single') {
      orderedContours.push(opt.partContour);
      pos = opt.partContour.endPoint;
    } else if (opt.kind === 'single_with_sub') {
      const res = emitPartNode(opt.node, pos, nextTarget, ctx, opt.partContour);
      orderedContours.push(...res.emitted);
      pos = res.endPos;
    } else {
      orderedContours.push(...opt.contours);
      pos = opt.contours[opt.contours.length - 1].endPoint;
    }
  }

  return refineClosedAnchors(orderedContours, startPos, endTarget, ctx.customStartPoints, {
    lockFirstNearOrigin: true,
  });
}

/**
 * Tối ưu đường cắt khi TẮT "Cắt An Toàn":
 * So sánh lân cận gần nhất + 2-opt (trọn vòng) với chiến lược cột dải X có xẻ nửa (có phạt 150 mm/pierce).
 */
function optimizeFreeOrder(
  rootNodes,
  ripCutItem,
  startPos,
  endTarget,
  ctx,
  precomputedSafeContours = null,
) {
  if (rootNodes.length === 0) return [];

  // Ứng viên 1: Lân cận gần nhất + tinh chỉnh 2-opt (không xẻ nửa)
  const remaining = [...rootNodes];
  const nnOrder = [];
  let pos = startPos;

  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < remaining.length; i += 1) {
      const cand = findBestCleanStartOnContour(remaining[i].item.contour, pos);
      const d = cand ? cand.distance : dist2D(pos, remaining[i].item.contour.startPoint);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    const chosen = remaining.splice(bestIdx, 1)[0];
    nnOrder.push(chosen);
    const cand = findBestCleanStartOnContour(chosen.item.contour, pos);
    pos = cand ? cand.point : chosen.item.contour.startPoint;
  }

  const centerOf = (n) => ({
    x: (n.item.bounds.minX + n.item.bounds.maxX) / 2,
    y: (n.item.bounds.minY + n.item.bounds.maxY) / 2,
  });

  if (nnOrder.length >= 4) {
    const centers = nnOrder.map(centerOf);
    let improved = true;
    let iter = 0;
    while (improved && iter < 60) {
      improved = false;
      iter += 1;
      const n = nnOrder.length;
      for (let i = 1; i < n - 1; i += 1) {
        const prevC = centers[i - 1];
        const currI = centers[i];
        for (let k = i + 1; k < n; k += 1) {
          const currK = centers[k];
          const nextC = k + 1 < n ? centers[k + 1] : endTarget;
          const oldCost = dist2D(prevC, currI) + dist2D(currK, nextC);
          const newCost = dist2D(prevC, currK) + dist2D(currI, nextC);
          if (newCost < oldCost - 1.0) {
            for (let l = i, r = k; l < r; l += 1, r -= 1) {
              const tmpN = nnOrder[l];
              nnOrder[l] = nnOrder[r];
              nnOrder[r] = tmpN;
              const tmpC = centers[l];
              centers[l] = centers[r];
              centers[r] = tmpC;
            }
            improved = true;
            break;
          }
        }
        if (improved) break;
      }
    }
  }

  const nnContoursRaw = [];
  pos = startPos;
  for (let i = 0; i < nnOrder.length; i += 1) {
    const nextHint = i + 1 < nnOrder.length ? centerOf(nnOrder[i + 1]) : endTarget;
    const res = emitPartNode(nnOrder[i], pos, nextHint, ctx);
    nnContoursRaw.push(...res.emitted);
    pos = res.endPos;
  }
  const candNN = refineClosedAnchors(nnContoursRaw, startPos, endTarget, ctx.customStartPoints, {
    lockFirstNearOrigin: true,
  });

  // Ứng viên 2: Safe-Cut DP (tái sử dụng nếu đã tính từ nhánh Cắt An Toàn)
  const candDP =
    precomputedSafeContours ?? optimizeSafeCutDP(rootNodes, ripCutItem, startPos, endTarget, ctx);

  const scoreCandidate = (contours) => {
    const splitChains = contours.filter((c) => c.isSplitChain).length;
    const extraPierces = Math.floor(splitChains / 2);
    let p = startPos;
    let rapid = 0;
    for (const c of contours) {
      rapid += dist2D(p, c.startPoint);
      p = c.endPoint;
    }
    if (ripCutItem) {
      const fullRip = buildFullRipCutContour(ripCutItem, p, ctx.maxY);
      if (fullRip) rapid += dist2D(p, fullRip.startPoint);
    }
    return rapid + ctx.splitHalfMinSavingPerPierceMm * extraPierces;
  };

  return scoreCandidate(candDP) < scoreCandidate(candNN) - 0.1 ? candDP : candNN;
}

// ============================================================================
// GAP GIỮ PHÔI (ÁP DỤNG DỪNG SỚM 0.5–1.0 mm)
// ============================================================================

function applyMicroJoints(contours, activeGapPartIds, gapMm) {
  const microJoints = [];
  if (!activeGapPartIds || activeGapPartIds.size === 0 || gapMm <= 0) {
    return { contours, microJoints };
  }

  const clampedGap = Math.max(
    CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.MIN_MM,
    Math.min(CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.MAX_MM, gapMm),
  );

  const updated = contours.map((contour) => {
    if (
      contour.role !== 'part' ||
      !contour.applyGapAtEnd ||
      !activeGapPartIds.has(contour.partId)
    ) {
      return contour;
    }

    const segs = contour.segments;
    if (!segs.length) return contour;

    const lastIdx = segs.length - 1;
    const lastSeg = segs[lastIdx];
    const len = computeSegmentLength(lastSeg);
    if (len <= clampedGap + 0.5) return contour;

    let newTo = null;
    if (lastSeg.type === 'G01') {
      const ux = (lastSeg.to.x - lastSeg.from.x) / len;
      const uy = (lastSeg.to.y - lastSeg.from.y) / len;
      newTo = {
        x: round1(lastSeg.to.x - ux * clampedGap),
        y: round1(lastSeg.to.y - uy * clampedGap),
        z: round1(lastSeg.to.z ?? 0),
      };
    } else if (isArcSegment(lastSeg)) {
      const arc = computeArcGeometry(lastSeg.from, lastSeg.to, lastSeg.radius, lastSeg.type);
      if (arc && arc.radius > 0.5) {
        const deltaAngle = (arc.sweep >= 0 ? 1 : -1) * (clampedGap / arc.radius);
        const endAngle = arc.startAngle + arc.sweep - deltaAngle;
        newTo = {
          x: round1(arc.cx + arc.radius * Math.cos(endAngle)),
          y: round1(arc.cy + arc.radius * Math.sin(endAngle)),
          z: round1(lastSeg.to.z ?? 0),
        };
      }
    }

    if (!newTo || dist2D(newTo, lastSeg.from) < 0.4 || dist2D(newTo, lastSeg.to) < 0.3) {
      return contour;
    }

    const nextSegs = segs.map((s, idx) =>
      idx === lastIdx ? { ...cloneSegment(s), to: newTo } : cloneSegment(s),
    );

    microJoints.push({
      partId: contour.partId,
      x: round1((newTo.x + lastSeg.to.x) / 2),
      y: round1((newTo.y + lastSeg.to.y) / 2),
      from: newTo,
      to: clonePoint(lastSeg.to),
      gapMm: clampedGap,
    });

    return {
      ...contour,
      endPoint: newTo,
      segments: nextSegs,
      isClosed: false,
      hasMicroJoint: true,
    };
  });

  return { contours: updated, microJoints };
}

// ============================================================================
// CHỐNG VA CHẠM HÌNH HỌC TUYỆT ĐỐI CHO CẮT NỐI CẦU (KỂ CẢ CUNG TRÒN G02/G03)
// ============================================================================

function pointToSegmentDist2D(pt, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  if (l2 <= 1e-12) return dist2D(pt, a);
  const t = Math.max(0, Math.min(1, ((pt.x - a.x) * dx + (pt.y - a.y) * dy) / l2));
  return Math.hypot(pt.x - (a.x + t * dx), pt.y - (a.y + t * dy));
}

function segmentsIntersectParam(a1, a2, b1, b2, tMin, tMax, uMin = -1e-4, uMax = 1 + 1e-4) {
  const rX = a2.x - a1.x;
  const rY = a2.y - a1.y;
  const sX = b2.x - b1.x;
  const sY = b2.y - b1.y;
  const denom = rX * sY - rY * sX;
  if (Math.abs(denom) <= 1e-9) return false;

  const qpx = b1.x - a1.x;
  const qpy = b1.y - a1.y;
  const t = (qpx * sY - qpy * sX) / denom;
  const u = (qpx * rY - qpy * rX) / denom;
  return t > tMin && t < tMax && u >= uMin && u <= uMax;
}

/**
 * Kiểm tra giao cắt giải tích giữa đoạn thẳng AB và cung tròn G02/G03 (giải phương trình bậc 2).
 */
function segmentIntersectsArc(a, b, arc, tMin, tMax) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const fx = a.x - arc.cx;
  const fy = a.y - arc.cy;

  const A = dx * dx + dy * dy;
  if (A <= 1e-12) return false;
  const B = 2 * (fx * dx + fy * dy);
  const C = fx * fx + fy * fy - arc.radius * arc.radius;
  const disc = B * B - 4 * A * C;
  if (disc < 0) return false;

  const sqrtDisc = Math.sqrt(Math.max(0, disc));
  const t1 = (-B - sqrtDisc) / (2 * A);
  const t2 = (-B + sqrtDisc) / (2 * A);

  for (const t of [t1, t2]) {
    if (t > tMin && t < tMax) {
      const qx = a.x + t * dx;
      const qy = a.y + t * dy;
      const ang = Math.atan2(qy - arc.cy, qx - arc.cx);
      if (isAngleOnArcSweep(ang, arc.startAngle, arc.sweep, 1e-4)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Tính khoảng cách tối thiểu từ đoạn thẳng AB tới 1 đoạn thẳng CD.
 */
function minDistSegmentToSegment(a, b, c, d) {
  if (segmentsIntersectParam(a, b, c, d, -1e-6, 1 + 1e-6, -1e-6, 1 + 1e-6)) return 0;
  return Math.min(
    pointToSegmentDist2D(a, c, d),
    pointToSegmentDist2D(b, c, d),
    pointToSegmentDist2D(c, a, b),
    pointToSegmentDist2D(d, a, b),
  );
}

/**
 * Tính khoảng cách xấp xỉ siêu chính xác từ đoạn thẳng AB tới 1 cung tròn G02/G03.
 */
function minDistSegmentToArc(a, b, seg, arc) {
  if (segmentIntersectsArc(a, b, arc, -1e-4, 1 + 1e-4)) return 0;

  let minD = Math.min(
    pointToSegmentDist2D(seg.from, a, b),
    pointToSegmentDist2D(seg.to, a, b),
  );

  // Kiểm tra chân đường cao từ tâm O lên đoạn AB
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  if (l2 > 1e-12) {
    const t = Math.max(0, Math.min(1, ((arc.cx - a.x) * dx + (arc.cy - a.y) * dy) / l2));
    const closest = { x: a.x + t * dx, y: a.y + t * dy };
    const ang = Math.atan2(closest.y - arc.cy, closest.x - arc.cx);
    if (isAngleOnArcSweep(ang, arc.startAngle, arc.sweep, 1e-4)) {
      const d = Math.abs(Math.hypot(closest.x - arc.cx, closest.y - arc.cy) - arc.radius);
      if (d < minD) minD = d;
    }
  }

  for (const pt of [a, b]) {
    const ang = Math.atan2(pt.y - arc.cy, pt.x - arc.cx);
    if (isAngleOnArcSweep(ang, arc.startAngle, arc.sweep, 1e-4)) {
      const d = Math.abs(Math.hypot(pt.x - arc.cx, pt.y - arc.cy) - arc.radius);
      if (d < minD) minD = d;
    }
  }

  return minD;
}

function normalizeRemnantObstacles(remnantPolygons = []) {
  const result = [];
  if (!Array.isArray(remnantPolygons) || remnantPolygons.length === 0) return result;

  for (const poly of remnantPolygons) {
    if (!poly || poly.kind === 'in_hole') continue;
    const pts = Array.isArray(poly.points) ? poly.points : null;
    if (!pts || pts.length < 3) continue;

    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    const edges = [];
    for (let i = 0; i < pts.length; i += 1) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      if (a.x < minX) minX = a.x;
      if (a.x > maxX) maxX = a.x;
      if (a.y < minY) minY = a.y;
      if (a.y > maxY) maxY = a.y;
      edges.push({ a, b });
    }
    result.push({
      id: poly.id ?? `rem-${result.length + 1}`,
      bounds: { minX, maxX, minY, maxY },
      polygon: pts,
      edges,
    });
  }
  return result;
}

function buildBridgeSceneGeometry(validation, remnantPolygons = []) {
  const holesByParent = new Map();
  for (const h of validation.holes || []) {
    const list = holesByParent.get(h.parentId) ?? [];
    list.push({
      id: h.id,
      bounds: h.bounds,
      polygon: sampleContourPoints(h.contour, 1.5),
    });
    holesByParent.set(h.parentId, list);
  }

  const obstacles = [];
  for (const item of validation.classifiedContours || []) {
    if (item.role === 'rip_cut') continue;
    const segEntries = (item.contour?.segments || []).map((seg) => {
      if (isArcSegment(seg)) {
        const arc = computeArcGeometry(seg.from, seg.to, seg.radius, seg.type);
        const minX = Math.min(seg.from.x, seg.to.x) - (arc ? arc.radius : 0);
        const maxX = Math.max(seg.from.x, seg.to.x) + (arc ? arc.radius : 0);
        const minY = Math.min(seg.from.y, seg.to.y) - (arc ? arc.radius : 0);
        const maxY = Math.max(seg.from.y, seg.to.y) + (arc ? arc.radius : 0);
        return { seg, arc, minX, maxX, minY, maxY };
      }
      return {
        seg,
        arc: null,
        minX: Math.min(seg.from.x, seg.to.x),
        maxX: Math.max(seg.from.x, seg.to.x),
        minY: Math.min(seg.from.y, seg.to.y),
        maxY: Math.max(seg.from.y, seg.to.y),
      };
    });

    obstacles.push({
      id: item.id,
      role: item.role,
      bounds: item.bounds,
      polygon: item.role === 'part' ? sampleContourPoints(item.contour, 1.5) : null,
      childHoles: item.role === 'part' ? (holesByParent.get(item.id) ?? []) : [],
      segEntries,
    });
  }

  return {
    obstacles,
    remnantObstacles: normalizeRemnantObstacles(remnantPolygons),
  };
}

function isPointInsideMaterialOfPart(pt, obs) {
  if (!obs.polygon) return false;
  if (
    pt.x < obs.bounds.minX - 0.05 ||
    pt.x > obs.bounds.maxX + 0.05 ||
    pt.y < obs.bounds.minY - 0.05 ||
    pt.y > obs.bounds.maxY + 0.05
  ) {
    return false;
  }
  if (!isPointInPolygon(pt, obs.polygon)) return false;
  for (const h of obs.childHoles) {
    if (
      pt.x >= h.bounds.minX &&
      pt.x <= h.bounds.maxX &&
      pt.y >= h.bounds.minY &&
      pt.y <= h.bounds.maxY &&
      isPointInPolygon(pt, h.polygon)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Kiểm tra đoạn Cắt nối cầu (ptA -> ptB) giữa fromPartId và toPartId có an toàn hình học tuyệt đối hay không:
 * 1. Độ dài trong (0.2, maxBridgeDistMm].
 * 2. Không giao cắt với bất kỳ đoạn G01 hay cung tròn G02/G03 nào của mọi chi tiết, lỗ, đường chia.
 * 3. Cách mọi vật cản thứ 3 (id !== fromPartId && id !== toPartId) tối thiểu >= 0.5 mm.
 * 4. CẤM TUYỆT ĐỐI cắt đè hoặc chạm < 1.0 mm vào bất kỳ đa giác Tôn thừa giữ lại (Tầng 1) nào.
 * 5. Không có bất kỳ điểm nội bộ nào lọt vào lòng vật liệu của chi tiết hay lòng tôn thừa.
 */
export function isBridgeSegmentSafe(
  ptA,
  ptB,
  fromPartId,
  toPartId,
  validationOrScene,
  maxBridgeDistMm = CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.MAX_DISTANCE_MM,
  remnantPolygons = null,
) {
  if (!ptA || !ptB) return false;
  const len = dist2D(ptA, ptB);
  if (len <= 0.2 || len > maxBridgeDistMm + EPS) return false;

  const scene = validationOrScene?.obstacles
    ? validationOrScene
    : buildBridgeSceneGeometry(validationOrScene, remnantPolygons ?? []);

  const remObstacles =
    Array.isArray(remnantPolygons)
      ? normalizeRemnantObstacles(remnantPolygons)
      : (scene.remnantObstacles ?? []);

  const minX = Math.min(ptA.x, ptB.x) - BRIDGE_OBSTACLE_CLEARANCE_MM - 0.2;
  const maxX = Math.max(ptA.x, ptB.x) + BRIDGE_OBSTACLE_CLEARANCE_MM + 0.2;
  const minY = Math.min(ptA.y, ptB.y) - BRIDGE_OBSTACLE_CLEARANCE_MM - 0.2;
  const maxY = Math.max(ptA.y, ptB.y) + BRIDGE_OBSTACLE_CLEARANCE_MM + 0.2;

  // 1 & 2. Kiểm tra giao cắt đoạn/cung và khe hở tới vật cản thứ 3
  for (const obs of scene.obstacles) {
    if (
      obs.bounds.maxX < minX ||
      obs.bounds.minX > maxX ||
      obs.bounds.maxY < minY ||
      obs.bounds.minY > maxY
    ) {
      continue;
    }

    const isEndpointPart = obs.id === fromPartId || obs.id === toPartId;
    const tMin = isEndpointPart ? 0.015 : -0.01;
    const tMax = isEndpointPart ? 0.985 : 1.01;

    for (const se of obs.segEntries) {
      if (se.maxX < minX || se.minX > maxX || se.maxY < minY || se.minY > maxY) {
        continue;
      }

      if (se.arc) {
        if (segmentIntersectsArc(ptA, ptB, se.arc, tMin, tMax)) {
          return false;
        }
        if (!isEndpointPart && minDistSegmentToArc(ptA, ptB, se.seg, se.arc) < BRIDGE_OBSTACLE_CLEARANCE_MM) {
          return false;
        }
      } else {
        if (segmentsIntersectParam(ptA, ptB, se.seg.from, se.seg.to, tMin, tMax)) {
          return false;
        }
        if (
          !isEndpointPart &&
          minDistSegmentToSegment(ptA, ptB, se.seg.from, se.seg.to) < BRIDGE_OBSTACLE_CLEARANCE_MM
        ) {
          return false;
        }
      }
    }
  }

  // 3. CẤM TUYỆT ĐỐI cắt đè hoặc chạm < 1.0 mm vào bất kỳ đa giác Tôn thừa giữ lại (Tầng 1) nào
  if (remObstacles.length > 0) {
    const remMinX = Math.min(ptA.x, ptB.x) - BRIDGE_REMNANT_CLEARANCE_MM - 0.2;
    const remMaxX = Math.max(ptA.x, ptB.x) + BRIDGE_REMNANT_CLEARANCE_MM + 0.2;
    const remMinY = Math.min(ptA.y, ptB.y) - BRIDGE_REMNANT_CLEARANCE_MM - 0.2;
    const remMaxY = Math.max(ptA.y, ptB.y) + BRIDGE_REMNANT_CLEARANCE_MM + 0.2;

    for (const remObs of remObstacles) {
      if (
        remObs.bounds.maxX < remMinX ||
        remObs.bounds.minX > remMaxX ||
        remObs.bounds.maxY < remMinY ||
        remObs.bounds.minY > remMaxY
      ) {
        continue;
      }
      if (isPointInPolygon(ptA, remObs.polygon) || isPointInPolygon(ptB, remObs.polygon)) {
        return false;
      }
      for (const edge of remObs.edges) {
        if (minDistSegmentToSegment(ptA, ptB, edge.a, edge.b) < BRIDGE_REMNANT_CLEARANCE_MM - 1e-4) {
          return false;
        }
      }
    }
  }

  // 4. Lấy mẫu dày dọc đoạn cầu để chắc chắn 100% nằm trong khe phế liệu, không đi qua lòng vật liệu hay tôn thừa
  const sampleCount = Math.max(7, Math.ceil(len / 1.5));
  for (let s = 1; s < sampleCount; s += 1) {
    const t = 0.04 + (0.92 * s) / sampleCount;
    const pt = {
      x: ptA.x + (ptB.x - ptA.x) * t,
      y: ptA.y + (ptB.y - ptA.y) * t,
    };
    for (const obs of scene.obstacles) {
      if (obs.role !== 'part') continue;
      if (isPointInsideMaterialOfPart(pt, obs)) {
        return false;
      }
    }
    for (const remObs of remObstacles) {
      if (
        pt.x >= remObs.bounds.minX - 0.1 &&
        pt.x <= remObs.bounds.maxX + 0.1 &&
        pt.y >= remObs.bounds.minY - 0.1 &&
        pt.y <= remObs.bounds.maxY + 0.1 &&
        isPointInPolygon(pt, remObs.polygon)
      ) {
        return false;
      }
    }
  }

  return true;
}

/**
 * Kiểm tra đoạn cầu nối mới (ptA -> ptB) có giao cắt hoặc chồng đè (kể cả ngược chiều trên chuỗi xẻ nửa)
 * với bất kỳ đoạn cầu nối nào đã phát sinh trước đó hay không.
 */
function doesSegmentCollideExistingBridges(ptA, ptB, existingBridges) {
  if (!existingBridges || existingBridges.length === 0) return false;
  const rX = ptB.x - ptA.x;
  const rY = ptB.y - ptA.y;
  const lenA = Math.hypot(rX, rY);
  if (lenA <= EPS) return false;

  const minX = Math.min(ptA.x, ptB.x) - 0.6;
  const maxX = Math.max(ptA.x, ptB.x) + 0.6;
  const minY = Math.min(ptA.y, ptB.y) - 0.6;
  const maxY = Math.max(ptA.y, ptB.y) + 0.6;
  const ux = rX / lenA;
  const uy = rY / lenA;

  for (let i = 0; i < existingBridges.length; i += 1) {
    const br = existingBridges[i];
    const b1 = br.from;
    const b2 = br.to;
    if (!b1 || !b2) continue;
    if (
      Math.max(b1.x, b2.x) < minX ||
      Math.min(b1.x, b2.x) > maxX ||
      Math.max(b1.y, b2.y) < minY ||
      Math.min(b1.y, b2.y) > maxY
    ) {
      continue;
    }

    const sX = b2.x - b1.x;
    const sY = b2.y - b1.y;
    const lenB = Math.hypot(sX, sY);
    if (lenB <= EPS) continue;

    // 1. Trùng 2 đầu mút (cùng chiều hoặc ngược chiều)
    const sameOrder = dist2D(ptA, b1) <= 0.35 && dist2D(ptB, b2) <= 0.35;
    const revOrder = dist2D(ptA, b2) <= 0.35 && dist2D(ptB, b1) <= 0.35;
    if (sameOrder || revOrder) return true;

    // 2. Song song / gần cùng đường thẳng có đoạn chồng đè
    const denom = rX * sY - rY * sX;
    const sinAng = Math.abs(denom) / (lenA * lenB);
    if (sinAng < 0.05) {
      const perp1 = Math.abs((b1.x - ptA.x) * -uy + (b1.y - ptA.y) * ux);
      const perp2 = Math.abs((b2.x - ptA.x) * -uy + (b2.y - ptA.y) * ux);
      const t1 = (b1.x - ptA.x) * ux + (b1.y - ptA.y) * uy;
      const t2 = (b2.x - ptA.x) * ux + (b2.y - ptA.y) * uy;
      const overlap = Math.min(lenA, Math.max(t1, t2)) - Math.max(0, Math.min(t1, t2));
      if (Math.min(perp1, perp2) <= 0.5 && overlap > 0.25) {
        return true;
      }
      continue;
    }

    // 3. Giao cắt chéo thực sự (trừ chạm điểm góc chung <= 0.2 mm)
    if (segmentsIntersectParam(ptA, ptB, b1, b2, 0.005, 0.995)) {
      return true;
    }
  }

  return false;
}

// ============================================================================
// CẦU NỐI KIÊM CHẺ XƯƠNG (<= 300 mm, BFS CHẺ ĐÔI MẢNG THẬT, KHÓA GAP & ĐỘ THOÁNG MỒI)
// ============================================================================

function rayDistanceToSegment2D(origin, dx, dy, a, b, minT = 0.25) {
  const sx = b.x - a.x;
  const sy = b.y - a.y;
  const denom = dx * sy - dy * sx;
  if (Math.abs(denom) <= 1e-9) return Number.POSITIVE_INFINITY;
  const qpx = a.x - origin.x;
  const qpy = a.y - origin.y;
  const t = (qpx * sy - qpy * sx) / denom;
  if (t <= minT) return Number.POSITIVE_INFINITY;
  const u = (qpx * dy - qpy * dx) / denom;
  if (u < -1e-4 || u > 1 + 1e-4) return Number.POSITIVE_INFINITY;
  return t;
}

function rayDistanceToArc2D(origin, dx, dy, arc, minT = 0.25) {
  const fx = origin.x - arc.cx;
  const fy = origin.y - arc.cy;
  const A = dx * dx + dy * dy;
  if (A <= 1e-12) return Number.POSITIVE_INFINITY;
  const B = 2 * (fx * dx + fy * dy);
  const C = fx * fx + fy * fy - arc.radius * arc.radius;
  const disc = B * B - 4 * A * C;
  if (disc < 0) return Number.POSITIVE_INFINITY;
  const sqrtD = Math.sqrt(Math.max(0, disc));
  let best = Number.POSITIVE_INFINITY;
  for (const t of [(-B - sqrtD) / (2 * A), (-B + sqrtD) / (2 * A)]) {
    if (t <= minT || t >= best) continue;
    const qx = origin.x + dx * t;
    const qy = origin.y + dy * t;
    const ang = Math.atan2(qy - arc.cy, qx - arc.cx);
    if (isAngleOnArcSweep(ang, arc.startAngle, arc.sweep, 1e-4)) {
      best = t;
    }
  }
  return best;
}

function rayDistanceToObstacles(origin, dx, dy, maxDist, scene, scanBounds) {
  let best = maxDist;
  const endX = origin.x + dx * maxDist;
  const endY = origin.y + dy * maxDist;
  const rMinX = Math.min(origin.x, endX) - 1;
  const rMaxX = Math.max(origin.x, endX) + 1;
  const rMinY = Math.min(origin.y, endY) - 1;
  const rMaxY = Math.max(origin.y, endY) + 1;

  if (scanBounds) {
    if (dx < -1e-6 && origin.x > scanBounds.minX) {
      best = Math.min(best, (scanBounds.minX - origin.x) / dx);
    } else if (dx > 1e-6 && origin.x < scanBounds.maxX) {
      best = Math.min(best, (scanBounds.maxX - origin.x) / dx);
    }
    if (dy < -1e-6 && origin.y > scanBounds.minY) {
      best = Math.min(best, (scanBounds.minY - origin.y) / dy);
    } else if (dy > 1e-6 && origin.y < scanBounds.maxY) {
      best = Math.min(best, (scanBounds.maxY - origin.y) / dy);
    }
  }

  for (const obs of scene.obstacles) {
    if (
      obs.bounds.maxX < rMinX ||
      obs.bounds.minX > rMaxX ||
      obs.bounds.maxY < rMinY ||
      obs.bounds.minY > rMaxY
    ) {
      continue;
    }
    for (const se of obs.segEntries) {
      if (se.maxX < rMinX || se.minX > rMaxX || se.maxY < rMinY || se.minY > rMaxY) continue;
      const t = se.arc
        ? rayDistanceToArc2D(origin, dx, dy, se.arc)
        : rayDistanceToSegment2D(origin, dx, dy, se.seg.from, se.seg.to);
      if (t < best) best = t;
    }
  }

  for (const remObs of scene.remnantObstacles ?? []) {
    if (
      remObs.bounds.maxX < rMinX ||
      remObs.bounds.minX > rMaxX ||
      remObs.bounds.maxY < rMinY ||
      remObs.bounds.minY > rMaxY
    ) {
      continue;
    }
    for (const edge of remObs.edges) {
      const t = rayDistanceToSegment2D(origin, dx, dy, edge.a, edge.b);
      if (t < best) best = t;
    }
  }

  return best;
}

/**
 * Kiểm tra an toàn tuyệt đối điểm đục mồi ptStart của cầu dẫn vào kiêm chẻ xương:
 * 1. Nằm gọn trong khổ tôn chuẩn (X >= 0, Y >= 0, Y <= maxY, X <= maxX).
 * 2. Không nằm trong lòng vật liệu chi tiết nào và cách mọi đa giác tôn thừa Tầng 1 >= 1.0 mm.
 * 3. Độ thoáng vuông góc dọc cổ cầu >= 30 mm (cấm đục mồi trong khe hẹp < 30 mm).
 */
function isPiercePointCorridorSafe(piercePt, ux, uy, bridgeLen, scene, scanBounds) {
  const maxY = scanBounds?.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM;
  const maxX = scanBounds?.maxX ?? Number.POSITIVE_INFINITY;
  if (
    piercePt.x < -0.05 ||
    piercePt.x > maxX + 0.05 ||
    piercePt.y < -0.05 ||
    piercePt.y > maxY + 0.05
  ) {
    return false;
  }

  for (const obs of scene.obstacles) {
    if (obs.role === 'part' && isPointInsideMaterialOfPart(piercePt, obs)) {
      return false;
    }
  }

  for (const remObs of scene.remnantObstacles ?? []) {
    if (
      piercePt.x >= remObs.bounds.minX - BRIDGE_REMNANT_CLEARANCE_MM - 0.5 &&
      piercePt.x <= remObs.bounds.maxX + BRIDGE_REMNANT_CLEARANCE_MM + 0.5 &&
      piercePt.y >= remObs.bounds.minY - BRIDGE_REMNANT_CLEARANCE_MM - 0.5 &&
      piercePt.y <= remObs.bounds.maxY + BRIDGE_REMNANT_CLEARANCE_MM + 0.5
    ) {
      if (isPointInPolygon(piercePt, remObs.polygon)) return false;
      for (const edge of remObs.edges) {
        if (pointToSegmentDist2D(piercePt, edge.a, edge.b) < BRIDGE_REMNANT_CLEARANCE_MM - 1e-4) {
          return false;
        }
      }
    }
  }

  const nx = -uy;
  const ny = ux;
  const probeOffsets = [0, Math.min(3.0, bridgeLen * 0.15)];
  if (bridgeLen >= 30) {
    probeOffsets.push(Math.min(15.0, bridgeLen * 0.45));
  }

  for (const off of probeOffsets) {
    const probe = {
      x: piercePt.x + ux * off,
      y: piercePt.y + uy * off,
    };
    const dPos = rayDistanceToObstacles(probe, nx, ny, 600, scene, scanBounds);
    const dNeg = rayDistanceToObstacles(probe, -nx, -ny, 600, scene, scanBounds);
    if (dPos + dNeg < MIN_PIERCE_CORRIDOR_MM - 0.1) {
      return false;
    }
  }

  return true;
}

function getOrBuildPocketSplitGrid(pocket) {
  if (pocket._splitGrid) return pocket._splitGrid;
  const cols = pocket.gridCols;
  const cells = pocket.cells || [];
  let cMin = Number.POSITIVE_INFINITY;
  let cMax = Number.NEGATIVE_INFINITY;
  let rMin = Number.POSITIVE_INFINITY;
  let rMax = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < cells.length; i += 1) {
    const idx = cells[i];
    const r = Math.floor(idx / cols);
    const c = idx - r * cols;
    if (c < cMin) cMin = c;
    if (c > cMax) cMax = c;
    if (r < rMin) rMin = r;
    if (r > rMax) rMax = r;
  }

  const localW = Math.max(1, cMax - cMin + 1);
  const localH = Math.max(1, rMax - rMin + 1);
  const mask = new Uint8Array(localW * localH);
  for (let i = 0; i < cells.length; i += 1) {
    const idx = cells[i];
    const r = Math.floor(idx / cols);
    const c = idx - r * cols;
    mask[(r - rMin) * localW + (c - cMin)] = 1;
  }

  const total = localW * localH;
  const grid = {
    cMin,
    rMin,
    localW,
    localH,
    mask,
    cellMm: pocket.cellMm || 5,
    active: new Uint8Array(mask),
    visitedMarks: new Int32Array(total),
    visitStamp: 0,
    queue: new Int32Array(total),
    cutIndices: new Int32Array(total),
  };
  pocket._splitGrid = grid;
  return grid;
}

/**
 * Thu thập nhanh các ô lưới 5 mm của túi bị đoạn (ptA -> ptB) cắt qua (O(chiều dài đoạn)),
 * dùng làm bước tiền lọc siêu nhanh trước khi kiểm tra va chạm và chạy BFS chia đôi túi.
 */
function collectPocketCutIndices(ptA, ptB, grid, scanBounds) {
  const { cMin, rMin, localW, localH, mask, cellMm, cutIndices } = grid;
  const cutRadius = Math.max(7.5, cellMm * 1.5);
  const sMinX = Math.min(ptA.x, ptB.x) - cutRadius;
  const sMaxX = Math.max(ptA.x, ptB.x) + cutRadius;
  const sMinY = Math.min(ptA.y, ptB.y) - cutRadius;
  const sMaxY = Math.max(ptA.y, ptB.y) + cutRadius;

  const lc1 = Math.max(0, Math.floor((sMinX - scanBounds.minX) / cellMm) - cMin);
  const lc2 = Math.min(localW - 1, Math.ceil((sMaxX - scanBounds.minX) / cellMm) - cMin);
  const lr1 = Math.max(0, Math.floor((sMinY - scanBounds.minY) / cellMm) - rMin);
  const lr2 = Math.min(localH - 1, Math.ceil((sMaxY - scanBounds.minY) / cellMm) - rMin);

  let cutCount = 0;
  for (let lr = lr1; lr <= lr2; lr += 1) {
    const cy = scanBounds.minY + (rMin + lr + 0.5) * cellMm;
    const rowOff = lr * localW;
    for (let lc = lc1; lc <= lc2; lc += 1) {
      const idx = rowOff + lc;
      if (!mask[idx]) continue;
      const cx = scanBounds.minX + (cMin + lc + 0.5) * cellMm;
      if (pointToSegmentDist2D({ x: cx, y: cy }, ptA, ptB) <= cutRadius) {
        cutIndices[cutCount++] = idx;
      }
    }
  }
  return cutCount;
}

/**
 * Kiểm định BFS chẻ đôi mảng thật trên lưới 5 mm cục bộ của túi đặc nặng:
 * Đường cắt (ptA -> ptB) chỉ đạt chuẩn chẻ xương nếu tách túi thành >= 2 mảnh rõ rệt (>= 0.015 m²),
 * với mảnh lớn nhất < ngưỡng túi và <= 75% diện tích túi ban đầu.
 */
function doesSegmentSplitHeavyPocket(ptA, ptB, pocket, scanBounds, precomputedCutCount = -1) {
  const pb = pocket.bounds;
  const pad = 12;
  if (
    Math.max(ptA.x, ptB.x) < pb.x1 - pad ||
    Math.min(ptA.x, ptB.x) > pb.x2 + pad ||
    Math.max(ptA.y, ptB.y) < pb.y1 - pad ||
    Math.min(ptA.y, ptB.y) > pb.y2 + pad
  ) {
    return null;
  }

  const grid = getOrBuildPocketSplitGrid(pocket);
  const { localW, localH, cellMm, active, visitedMarks, queue, cutIndices } = grid;
  const total = localW * localH;

  const cutCount =
    precomputedCutCount >= 0
      ? precomputedCutCount
      : collectPocketCutIndices(ptA, ptB, grid, scanBounds);
  if (cutCount < 3) return null;

  for (let i = 0; i < cutCount; i += 1) {
    active[cutIndices[i]] = 0;
  }

  grid.visitStamp += 1;
  if (grid.visitStamp >= 0x7fffffff) {
    visitedMarks.fill(0);
    grid.visitStamp = 1;
  }
  const stamp = grid.visitStamp;
  const cellArea = cellMm * cellMm;
  const pocketMinArea = pocket.minAreaThresholdMm2 ?? HEAVY_POCKET_MIN_AREA_MM2;
  const maxAllowedByArea = Math.ceil(pocketMinArea / cellArea);
  const maxAllowedByRatio =
    pocket.areaMm2 > 0 ? Math.floor((pocket.areaMm2 * 0.75) / cellArea) + 1 : total + 1;
  const abortCells = Math.min(maxAllowedByArea, maxAllowedByRatio);

  const majorAreas = [];
  let aborted = false;

  for (let idx = 0; idx < total; idx += 1) {
    if (!active[idx] || visitedMarks[idx] === stamp) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = idx;
    visitedMarks[idx] = stamp;
    while (head < tail) {
      const cur = queue[head++];
      const lr = (cur / localW) | 0;
      const lc = cur - lr * localW;
      if (lc > 0) {
        const n = cur - 1;
        if (active[n] && visitedMarks[n] !== stamp) {
          visitedMarks[n] = stamp;
          queue[tail++] = n;
        }
      }
      if (lc + 1 < localW) {
        const n = cur + 1;
        if (active[n] && visitedMarks[n] !== stamp) {
          visitedMarks[n] = stamp;
          queue[tail++] = n;
        }
      }
      if (lr > 0) {
        const n = cur - localW;
        if (active[n] && visitedMarks[n] !== stamp) {
          visitedMarks[n] = stamp;
          queue[tail++] = n;
        }
      }
      if (lr + 1 < localH) {
        const n = cur + localW;
        if (active[n] && visitedMarks[n] !== stamp) {
          visitedMarks[n] = stamp;
          queue[tail++] = n;
        }
      }
      if (tail >= abortCells) {
        aborted = true;
        break;
      }
    }
    if (aborted) break;
    const compArea = tail * cellArea;
    if (compArea >= 15_000) {
      majorAreas.push(compArea);
    }
  }

  for (let i = 0; i < cutCount; i += 1) {
    active[cutIndices[i]] = 1;
  }

  if (aborted || majorAreas.length < 2) return null;
  const maxSubAreaMm2 = Math.max(...majorAreas);
  const maxSubRatio = pocket.areaMm2 > 0 ? maxSubAreaMm2 / pocket.areaMm2 : 1;
  if (maxSubAreaMm2 >= pocketMinArea || maxSubRatio > 0.75) {
    return null;
  }

  return {
    ok: true,
    comps: majorAreas.length,
    maxSubAreaMm2,
    maxSubRatio,
    cutCount,
  };
}

function collectPocketBoundaryCandidatesForPart(partItem, pocket) {
  const pb = pocket.bounds;
  const nearPad = 65;
  const extraTargets = [
    pocket.centroid,
    { x: pb.x1, y: pb.y1 },
    { x: pb.x2, y: pb.y1 },
    { x: pb.x2, y: pb.y2 },
    { x: pb.x1, y: pb.y2 },
    { x: (pb.x1 + pb.x2) / 2, y: pb.y1 },
    { x: (pb.x1 + pb.x2) / 2, y: pb.y2 },
    { x: pb.x1, y: (pb.y1 + pb.y2) / 2 },
    { x: pb.x2, y: (pb.y1 + pb.y2) / 2 },
  ];

  const raw = collectDiscreteStartCandidates(partItem.contour, extraTargets);
  const segs = partItem.contour?.segments || [];
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    if (!isCleanStraightSegment(seg, MIN_CLEAN_G01)) continue;
    const sMinX = Math.min(seg.from.x, seg.to.x);
    const sMaxX = Math.max(seg.from.x, seg.to.x);
    const sMinY = Math.min(seg.from.y, seg.to.y);
    const sMaxY = Math.max(seg.from.y, seg.to.y);
    if (
      sMaxX < pb.x1 - 35 ||
      sMinX > pb.x2 + 35 ||
      sMaxY < pb.y1 - 35 ||
      sMinY > pb.y2 + 35
    ) {
      continue;
    }
    const len = computeSegmentLength(seg);
    if (len < 30) continue;
    const steps = Math.min(6, Math.max(2, Math.floor(len / 55)));
    for (let k = 1; k < steps; k += 1) {
      const off = (len * k) / steps;
      if (off < 5 || off > len - 5) continue;
      raw.push({
        segIndex: i,
        offset: off,
        point: interpolateOnLine(seg.from, seg.to, off, len),
      });
    }
  }

  const near = [];
  for (const c of raw) {
    const pt = c.point;
    if (
      pt.x < pb.x1 - nearPad ||
      pt.x > pb.x2 + nearPad ||
      pt.y < pb.y1 - nearPad ||
      pt.y > pb.y2 + nearPad
    ) {
      continue;
    }
    if (!near.some((ex) => dist2D(ex.point, pt) < 12)) {
      near.push(c);
    }
  }
  return near.slice(0, 14);
}

/**
 * Tính & cache danh sách các cặp hình học (part1, part2) có thể tạo Cầu nối kiêm chẻ xương
 * cắt xuyên qua cổ của 1 túi đặc nặng (độc lập với thứ tự cắt, tái sử dụng qua 8 tổ hợp Auto-Pilot).
 */
function getGeometricSkeletonPairsForPocket(
  pocket,
  validation,
  tier1Plan,
  bridgeScene,
  maxDistMm,
) {
  if (!tier1Plan._skeletonPairsByPocketKey) {
    tier1Plan._skeletonPairsByPocketKey = new Map();
  }
  const cacheKey = `${pocket.id}:${round1(maxDistMm)}`;
  if (tier1Plan._skeletonPairsByPocketKey.has(cacheKey)) {
    return tier1Plan._skeletonPairsByPocketKey.get(cacheKey);
  }

  const pb = pocket.bounds;
  const scanBounds = tier1Plan.scanBounds;
  const grid = getOrBuildPocketSplitGrid(pocket);
  const pad = 12;
  const level0Parts = (validation.parts || []).filter(
    (p) =>
      (p.nestingLevel ?? 0) === 0 &&
      p.contour?.isClosed &&
      p.bounds.maxX >= pb.x1 - 35 &&
      p.bounds.minX <= pb.x2 + 35 &&
      p.bounds.maxY >= pb.y1 - 35 &&
      p.bounds.minY <= pb.y2 + 35,
  );

  const candsByPart = level0Parts.map((part) => ({
    part,
    cands: collectPocketBoundaryCandidatesForPart(part, pocket),
  }));

  const pairs = [];
  for (let i = 0; i < candsByPart.length; i += 1) {
    const e1 = candsByPart[i];
    if (!e1.cands.length) continue;
    const b1 = e1.part.bounds;

    for (let j = i + 1; j < candsByPart.length; j += 1) {
      const e2 = candsByPart[j];
      if (!e2.cands.length) continue;
      const b2 = e2.part.bounds;
      const dxBox = Math.max(0, b1.minX - b2.maxX, b2.minX - b1.maxX);
      const dyBox = Math.max(0, b1.minY - b2.maxY, b2.minY - b1.maxY);
      if (Math.hypot(dxBox, dyBox) > maxDistMm + 1) continue;

      let bestPair = null;
      for (const c1 of e1.cands) {
        for (const c2 of e2.cands) {
          const d = dist2D(c1.point, c2.point);
          if (d < 20 || d > maxDistMm + EPS) continue;
          if (bestPair && d >= bestPair.geomScore) continue;
          if (
            Math.max(c1.point.x, c2.point.x) < pb.x1 - pad ||
            Math.min(c1.point.x, c2.point.x) > pb.x2 + pad ||
            Math.max(c1.point.y, c2.point.y) < pb.y1 - pad ||
            Math.min(c1.point.y, c2.point.y) > pb.y2 + pad
          ) {
            continue;
          }

          // Bước 1: tiền lọc siêu nhanh xem đoạn có cắt ít nhất 3 ô của túi không
          const cutCount = collectPocketCutIndices(c1.point, c2.point, grid, scanBounds);
          if (cutCount < 3) continue;

          // Bước 2: kiểm tra va chạm phôi & tôn thừa trước khi chạy BFS lưới 5 mm
          if (
            !isBridgeSegmentSafe(
              c1.point,
              c2.point,
              e1.part.id,
              e2.part.id,
              bridgeScene,
              maxDistMm,
            )
          ) {
            continue;
          }

          // Bước 3: kiểm định BFS chia đôi mảng thật (tái dùng cutIndices + thoát sớm)
          const splitInfo = doesSegmentSplitHeavyPocket(
            c1.point,
            c2.point,
            pocket,
            scanBounds,
            cutCount,
          );
          if (!splitInfo) continue;

          const geomScore = d + splitInfo.maxSubRatio * 120;
          if (!bestPair || geomScore < bestPair.geomScore) {
            bestPair = {
              id1: e1.part.id,
              id2: e2.part.id,
              cand1: c1,
              cand2: c2,
              dist: d,
              maxSubAreaMm2: splitInfo.maxSubAreaMm2,
              maxSubRatio: splitInfo.maxSubRatio,
              geomScore,
            };
          }
        }
      }

      if (bestPair) {
        pairs.push(bestPair);
      }
    }
  }

  pairs.sort((a, b) => a.geomScore - b.geomScore);
  tier1Plan._skeletonPairsByPocketKey.set(cacheKey, pairs);
  return pairs;
}

/**
 * Lập kế hoạch & áp dụng "Cầu nối kiêm chẻ xương" cho các mảng đặc nặng >= 0.15 m²:
 * - Khóa Gap đồng nhất: bỏ qua tuyệt đối mọi phôi có Gap giữ phôi (cả làm đầu nguồn A lẫn đích B).
 * - Hỗ trợ cả cặp liền kề (-2 mồi) và cặp không liền kề dùng cầu dẫn vào lùi 0.4 mm từ rãnh phôi đã cắt trước (-1 mồi).
 * - Kiểm tra an toàn điểm đục mồi: trong khổ tôn, cách tôn thừa Tầng 1 >= 1.0 mm, độ thoáng >= 30 mm.
 * - Sắp xếp theo MRV (túi khan hiếm phương án chọn trước) để tránh tranh giành cùng 1 phôi đích (như 2 túi trên 288.CNC).
 * - Bảo toàn 100% điều kiện Cắt An Toàn (partMinX không giảm) và không tái neo contour đã mở Gap.
 */
function planAndApplySkeletonBridges(
  contours,
  validation,
  activeGapPartIds,
  tier1Plan,
  bridgeScene,
  options = {},
) {
  const handledPocketIds = new Set();
  const bridges = [];
  const working = contours.map((c) => ({
    ...c,
    segments: c.segments.map(cloneSegment),
  }));

  if (
    !tier1Plan ||
    tier1Plan.isEmpty ||
    tier1Plan.effectiveMode !== REMNANT_MODES.SMART ||
    !tier1Plan.heavyPockets?.length ||
    working.length < 2
  ) {
    return { contours: working, bridges, handledPocketIds };
  }

  const maxDistMm = Math.max(
    CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.SKELETON_BRIDGE_MIN_MM,
    Math.min(
      CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.SKELETON_BRIDGE_MAX_LIMIT_MM,
      Number(options.skeletonBridgeMaxDistanceMm) ||
        CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.SKELETON_BRIDGE_MAX_DISTANCE_MM,
    ),
  );
  const scanBounds = tier1Plan.scanBounds;
  const partById = new Map((validation.parts || []).map((p) => [p.id, p]));

  const buildOrderMap = () => {
    const map = new Map();
    for (let i = 0; i < working.length; i += 1) {
      const c = working[i];
      if (c.role !== 'part') continue;
      if (Array.isArray(c.bridgedPartIds) && c.bridgedPartIds.length > 0) {
        for (const pid of c.bridgedPartIds) {
          map.set(pid, i);
        }
      } else {
        map.set(c.partId, i);
      }
    }
    return map;
  };

  const evaluateDirectedCandidate = (geomPair, orderMap) => {
    const idx1 = orderMap.get(geomPair.id1);
    const idx2 = orderMap.get(geomPair.id2);
    if (idx1 === undefined || idx2 === undefined || idx1 === idx2) return null;

    const firstIs1 = idx1 < idx2;
    const fromPartId = firstIs1 ? geomPair.id1 : geomPair.id2;
    const toPartId = firstIs1 ? geomPair.id2 : geomPair.id1;
    const idxA = firstIs1 ? idx1 : idx2;
    const idxB = firstIs1 ? idx2 : idx1;
    const candA = firstIs1 ? geomPair.cand1 : geomPair.cand2;
    const candB = firstIs1 ? geomPair.cand2 : geomPair.cand1;

    // Khóa Gap đồng nhất #1: tuyệt đối không chạm bất kỳ phôi nào đang có Gap giữ phôi
    if (activeGapPartIds.has(fromPartId) || activeGapPartIds.has(toPartId)) return null;

    // Tôn trọng override bật/tắt Cắt nối cầu theo từng phôi
    if (
      options.activeBridgePartIds &&
      (!options.activeBridgePartIds.has(fromPartId) || !options.activeBridgePartIds.has(toPartId))
    ) {
      return null;
    }

    const cA = working[idxA];
    const cB = working[idxB];
    if (!cA || !cB || cA.role !== 'part' || cB.role !== 'part') return null;
    if (cA.hasMicroJoint || cB.hasMicroJoint) return null;

    // Đích B bắt buộc là contour khép kín sạch chưa bị gộp, chưa gắn cầu dẫn vào, chưa ghim thủ công
    if (
      !cB.isClosed ||
      cB.hasCustomStart ||
      cB.hasLeadInBridge ||
      (cB.bridgedPartIds?.length ?? 0) > 1
    ) {
      return null;
    }

    const firstOriginAllowed =
      idxA !== 0 ||
      cA.hasCustomStart ||
      dist2D(ORIGIN_POINT, candA.point) <=
        computeOriginBestCleanDist(cA) + FIRST_PIERCE_MAX_EXTRA_ORIGIN_MM + 0.1;

    const canAdjacentMerge =
      idxB === idxA + 1 &&
      cA.isClosed &&
      !cA.hasCustomStart &&
      !cA.hasLeadInBridge &&
      !((cA.bridgedPartIds?.length ?? 0) > 1) &&
      firstOriginAllowed &&
      candA.point.x >= -0.05 &&
      candA.point.y >= -0.05 &&
      candA.point.y <= (scanBounds?.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM) + 0.05;

    if (canAdjacentMerge) {
      if (doesSegmentCollideExistingBridges(candA.point, candB.point, bridges)) {
        return null;
      }
      return {
        mode: 'adjacent',
        fromPartId,
        toPartId,
        idxA,
        idxB,
        candA,
        candB,
        dist: geomPair.dist,
        score: geomPair.geomScore - 40,
      };
    }

    // Chế độ cầu dẫn vào (cặp không liền kề, giữ nguyên 100% vị trí & Cắt An Toàn của B)
    const fromPart = partById.get(fromPartId);
    if (!fromPart?.contour) return null;
    const dx = candB.point.x - candA.point.x;
    const dy = candB.point.y - candA.point.y;
    const len = Math.hypot(dx, dy);
    if (len < 20) return null;
    const ux = dx / len;
    const uy = dy / len;

    // Hậu kiểm khoảng lùi sau làm tròn SeYoung 1 chữ số thập phân đạt cứng >= 0.5 mm so với biên phôi nguồn
    let ptAStart = null;
    for (let step = 0; step <= 8; step += 1) {
      const offsetMm = SKELETON_BRIDGE_STANDOFF_MM + step * 0.1;
      if (len - offsetMm < 15) break;
      const candidatePt = {
        x: round1(candA.point.x + ux * offsetMm),
        y: round1(candA.point.y + uy * offsetMm),
        z: 0,
      };
      if (distancePointToContourExact(candidatePt, fromPart.contour) >= SKELETON_BRIDGE_STANDOFF_MM - 1e-6) {
        ptAStart = candidatePt;
        break;
      }
    }
    if (!ptAStart) return null;

    // Khóa an toàn điểm đục mồi #2: trong khổ tôn, cách tôn thừa >= 1.0 mm, độ thoáng >= 30 mm
    if (!isPiercePointCorridorSafe(ptAStart, ux, uy, len, bridgeScene, scanBounds)) {
      return null;
    }
    if (
      !isBridgeSegmentSafe(
        ptAStart,
        candB.point,
        fromPartId,
        toPartId,
        bridgeScene,
        maxDistMm,
      )
    ) {
      return null;
    }
    if (doesSegmentCollideExistingBridges(ptAStart, candB.point, bridges)) {
      return null;
    }

    return {
      mode: 'lead_in',
      fromPartId,
      toPartId,
      idxA,
      idxB,
      candA,
      candB,
      ptAStart,
      dist: dist2D(ptAStart, candB.point),
      score: geomPair.geomScore,
    };
  };

  // Chuẩn bị trước ứng viên hình học cho từng túi và xử lý theo thứ tự MRV (túi ít lựa chọn nhất làm trước)
  const initialOrderMap = buildOrderMap();
  const pocketEntries = tier1Plan.heavyPockets.map((pocket) => {
    const geomPairs = getGeometricSkeletonPairsForPocket(
      pocket,
      validation,
      tier1Plan,
      bridgeScene,
      maxDistMm,
    );
    const validTargets = new Set();
    for (const gp of geomPairs) {
      const ev = evaluateDirectedCandidate(gp, initialOrderMap);
      if (ev) validTargets.add(ev.toPartId);
    }
    return { pocket, geomPairs, initTargetCount: validTargets.size };
  });

  pocketEntries.sort((a, b) => {
    if (a.initTargetCount !== b.initTargetCount) return a.initTargetCount - b.initTargetCount;
    return b.pocket.areaMm2 - a.pocket.areaMm2;
  });

  for (let peIdx = 0; peIdx < pocketEntries.length; peIdx += 1) {
    const { pocket, geomPairs } = pocketEntries[peIdx];
    if (!geomPairs.length) continue;

    const orderMap = buildOrderMap();
    const candidates = [];
    for (const gp of geomPairs) {
      const ev = evaluateDirectedCandidate(gp, orderMap);
      if (ev) candidates.push(ev);
    }
    if (!candidates.length) continue;

    // Thu thập các phôi đích khan hiếm của các túi còn lại phía sau để ưu tiên nhường nếu có phương án thay thế
    const reservedByLater = new Set();
    for (let k = peIdx + 1; k < pocketEntries.length; k += 1) {
      const laterTargets = new Set();
      for (const gp of pocketEntries[k].geomPairs) {
        const ev = evaluateDirectedCandidate(gp, orderMap);
        if (ev) laterTargets.add(ev.toPartId);
      }
      if (laterTargets.size === 1) {
        reservedByLater.add([...laterTargets][0]);
      }
    }

    candidates.sort((a, b) => {
      const aConf = reservedByLater.has(a.toPartId) ? 1 : 0;
      const bConf = reservedByLater.has(b.toPartId) ? 1 : 0;
      if (aConf !== bConf) return aConf - bConf;
      return a.score - b.score;
    });

    const chosen = candidates[0];
    const partB = partById.get(chosen.toPartId);
    if (!partB) continue;

    const cB = working[chosen.idxB];
    const reB = buildRotatedClosedContour(
      {
        ...cB,
        segments: partB.contour.segments.map(cloneSegment),
        startPoint: clonePoint(partB.contour.startPoint),
        endPoint: clonePoint(partB.contour.endPoint),
        isClosed: true,
      },
      chosen.candB.segIndex,
      chosen.candB.offset,
      {
        partId: cB.partId,
        parentId: cB.parentId,
        nestingLevel: cB.nestingLevel,
        isNestedPart: cB.isNestedPart,
        partMinX: cB.partMinX,
        role: cB.role,
        applyGapAtEnd: cB.applyGapAtEnd,
      },
    );

    if (chosen.mode === 'adjacent') {
      const partA = partById.get(chosen.fromPartId);
      const cA = working[chosen.idxA];
      if (!partA || !cA) continue;
      const reA = buildRotatedClosedContour(
        {
          ...cA,
          segments: partA.contour.segments.map(cloneSegment),
          startPoint: clonePoint(partA.contour.startPoint),
          endPoint: clonePoint(partA.contour.endPoint),
          isClosed: true,
        },
        chosen.candA.segIndex,
        chosen.candA.offset,
        {
          partId: cA.partId,
          parentId: cA.parentId,
          nestingLevel: cA.nestingLevel,
          isNestedPart: cA.isNestedPart,
          partMinX: cA.partMinX,
          role: cA.role,
          applyGapAtEnd: cA.applyGapAtEnd,
        },
      );

      if (
        !isBridgeSegmentSafe(
          reA.endPoint,
          reB.startPoint,
          chosen.fromPartId,
          chosen.toPartId,
          bridgeScene,
          maxDistMm,
        )
      ) {
        continue;
      }

      const bridgeSeg = {
        type: 'G01',
        from: clonePoint(reA.endPoint),
        to: clonePoint(reB.startPoint),
        isBridge: true,
        bridgeKind: 'skeleton_split',
      };

      working[chosen.idxA] = {
        ...cA,
        startPoint: clonePoint(reA.startPoint),
        endPoint: clonePoint(reB.endPoint),
        segments: [...reA.segments, bridgeSeg, ...reB.segments],
        isClosed: false,
        bridgedPartIds: [...(cA.bridgedPartIds ?? [cA.partId]), cB.partId],
      };
      working.splice(chosen.idxB, 1);

      bridges.push({
        fromPartId: chosen.fromPartId,
        toPartId: chosen.toPartId,
        from: clonePoint(bridgeSeg.from),
        to: clonePoint(bridgeSeg.to),
        length: Number(dist2D(bridgeSeg.from, bridgeSeg.to).toFixed(1)),
        bridgeKind: 'skeleton_split',
        pocketId: pocket.id,
      });
      handledPocketIds.add(pocket.id);
    } else {
      const leadSeg = {
        type: 'G01',
        from: clonePoint(chosen.ptAStart),
        to: clonePoint(reB.startPoint),
        isBridge: true,
        bridgeKind: 'skeleton_split',
      };

      if (
        !isBridgeSegmentSafe(
          leadSeg.from,
          leadSeg.to,
          chosen.fromPartId,
          chosen.toPartId,
          bridgeScene,
          maxDistMm,
        )
      ) {
        continue;
      }

      working[chosen.idxB] = {
        ...reB,
        startPoint: clonePoint(leadSeg.from),
        endPoint: clonePoint(reB.endPoint),
        segments: [leadSeg, ...reB.segments],
        isClosed: false,
        hasLeadInBridge: true,
      };

      bridges.push({
        fromPartId: chosen.fromPartId,
        toPartId: chosen.toPartId,
        from: clonePoint(leadSeg.from),
        to: clonePoint(leadSeg.to),
        length: Number(dist2D(leadSeg.from, leadSeg.to).toFixed(1)),
        bridgeKind: 'skeleton_split',
        pocketId: pocket.id,
      });
      handledPocketIds.add(pocket.id);
    }
  }

  return { contours: working, bridges, handledPocketIds };
}

/**
 * Tìm cặp điểm sạch gần nhất (ưu tiên khe 4 mm) giữa 2 contour kín prev & curr (kể cả trên thân cung tròn G02/G03)
 * đảm bảo đoạn nối cầu an toàn hình học tuyệt đối (né mọi chi tiết & cách đa giác tôn thừa Tầng 1 >= 1.0 mm).
 */
function findBestSafeBridgePair(
  prevContour,
  currContour,
  maxBridgeDistMm,
  scene,
  existingBridges = [],
  navContext = null,
) {
  const candsA = collectDiscreteStartCandidates(prevContour);
  const candsB = collectDiscreteStartCandidates(currContour);
  const maxOriginDistForA = navContext?.maxOriginDistForA ?? Number.POSITIVE_INFINITY;
  const prevBefore = navContext?.prevBefore ?? null;
  const nextStart = navContext?.nextStart ?? null;

  // Chiếu chéo để bắt đúng điểm khe ngắn nhất trên thân cung lớn (R707, R2278.9) hoặc cạnh thẳng dài
  const refinedPairs = [];
  for (const ca of candsA) {
    const pb = findBestCleanStartOnContour(currContour, ca.point);
    if (!pb) continue;
    const pa = findBestCleanStartOnContour(prevContour, pb.point);
    if (!pa) continue;
    const d = dist2D(pa.point, pb.point);
    if (d > 0.2 && d <= maxBridgeDistMm + EPS) {
      if (Number.isFinite(maxOriginDistForA) && dist2D(ORIGIN_POINT, pa.point) > maxOriginDistForA + 0.1) {
        continue;
      }
      refinedPairs.push({ candA: pa, candB: pb, dist: d });
    }
  }
  for (const cb of candsB) {
    const pa = findBestCleanStartOnContour(prevContour, cb.point);
    if (!pa) continue;
    const pb = findBestCleanStartOnContour(currContour, pa.point);
    if (!pb) continue;
    const d = dist2D(pa.point, pb.point);
    if (d > 0.2 && d <= maxBridgeDistMm + EPS) {
      if (Number.isFinite(maxOriginDistForA) && dist2D(ORIGIN_POINT, pa.point) > maxOriginDistForA + 0.1) {
        continue;
      }
      refinedPairs.push({ candA: pa, candB: pb, dist: d });
    }
  }
  for (const guidePt of [prevBefore, nextStart]) {
    if (!guidePt) continue;
    const pa1 = findBestCleanStartOnContour(prevContour, guidePt);
    if (pa1) {
      const pb1 = findBestCleanStartOnContour(currContour, pa1.point);
      const pa1Ref = pb1 ? findBestCleanStartOnContour(prevContour, pb1.point) : null;
      if (pa1Ref && pb1) {
        const d1 = dist2D(pa1Ref.point, pb1.point);
        if (
          d1 > 0.2 &&
          d1 <= maxBridgeDistMm + EPS &&
          (!Number.isFinite(maxOriginDistForA) ||
            dist2D(ORIGIN_POINT, pa1Ref.point) <= maxOriginDistForA + 0.1)
        ) {
          refinedPairs.push({ candA: pa1Ref, candB: pb1, dist: d1 });
        }
      }
    }
    const pb2 = findBestCleanStartOnContour(currContour, guidePt);
    if (pb2) {
      const pa2 = findBestCleanStartOnContour(prevContour, pb2.point);
      const pb2Ref = pa2 ? findBestCleanStartOnContour(currContour, pa2.point) : null;
      if (pa2 && pb2Ref) {
        const d2 = dist2D(pa2.point, pb2Ref.point);
        if (
          d2 > 0.2 &&
          d2 <= maxBridgeDistMm + EPS &&
          (!Number.isFinite(maxOriginDistForA) ||
            dist2D(ORIGIN_POINT, pa2.point) <= maxOriginDistForA + 0.1)
        ) {
          refinedPairs.push({ candA: pa2, candB: pb2Ref, dist: d2 });
        }
      }
    }
  }

  const navCostOf = (pair) =>
    (prevBefore ? dist2D(prevBefore, pair.candA.point) : 0) +
    (nextStart ? dist2D(pair.candB.point, nextStart) : 0);

  refinedPairs.sort((a, b) => {
    if (Math.abs(a.dist - b.dist) > 1.5) return a.dist - b.dist;
    const na = navCostOf(a);
    const nb = navCostOf(b);
    if (Math.abs(na - nb) > 1.0) return na - nb;
    return a.dist - b.dist;
  });

  for (const pair of refinedPairs) {
    if (
      !doesSegmentCollideExistingBridges(pair.candA.point, pair.candB.point, existingBridges) &&
      isBridgeSegmentSafe(
        pair.candA.point,
        pair.candB.point,
        prevContour.partId,
        currContour.partId,
        scene,
        maxBridgeDistMm,
      )
    ) {
      return pair;
    }
  }
  return null;
}

/**
 * Áp dụng "Cắt nối cầu" thường (<= bridgeMaxDistanceMm, bỏ qua phôi có Gap giữ phôi và phôi đã gắn cầu dẫn vào):
 * - Kiểm tra va chạm hình học tuyệt đối (kể cả cung tròn G02/G03, chi tiết thứ 3, cầu nối đã sinh & đa giác tôn thừa Tầng 1 >= 1.0 mm).
 * - Tận dụng khe 4 mm bằng cách tái neo cặp (prev, curr) kể cả trên thân cung tròn,
 *   có đánh giá delta không tải trên cả đoạn vào prev lẫn đoạn thoát curr -> next,
 *   và khóa cứng không kéo điểm hạ tia đầu tiên (merged.length === 1) ra xa gốc (0,0) > +180 mm chỉ để ghép cầu.
 */
function applyBridgeCuts(
  contours,
  validation,
  activeGapPartIds,
  maxBridgeDistMm,
  ripCutEntry = null,
  precomputedScene = null,
  existingBridges = [],
  maxY = CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
  activeBridgePartIds = null,
  guideExtras = [],
) {
  const bridges = [];
  if (contours.length < 2) return { contours, bridges };

  const scene = precomputedScene ?? buildBridgeSceneGeometry(validation);
  const emittedBridges = Array.isArray(existingBridges)
    ? existingBridges.map((b) => ({ from: b.from, to: b.to }))
    : [];
  const boundsByPartId = new Map((validation.parts || []).map((p) => [p.id, p.bounds]));
  const extraGuideList = Array.isArray(guideExtras)
    ? guideExtras.filter((e) => e && e.startPoint && e.endPoint)
    : [];
  const merged = [];

  for (let idx = 0; idx < contours.length; idx += 1) {
    const curr = contours[idx];
    const prev = merged[merged.length - 1];
    const prevLastPartId = prev?.bridgedPartIds?.length
      ? prev.bridgedPartIds[prev.bridgedPartIds.length - 1]
      : prev?.partId;

    const canBridge =
      prev &&
      prev.role === 'part' &&
      curr.role === 'part' &&
      !curr.hasLeadInBridge &&
      !prev.hasMicroJoint &&
      !curr.hasMicroJoint &&
      !activeGapPartIds.has(prevLastPartId) &&
      !activeGapPartIds.has(curr.partId) &&
      (!activeBridgePartIds ||
        (activeBridgePartIds.has(prevLastPartId) && activeBridgePartIds.has(curr.partId)));

    if (canBridge) {
      // Bước 1: Thử nối trực tiếp tại điểm kết thúc hiện tại của prev -> điểm đầu curr
      const directDist = dist2D(prev.endPoint, curr.startPoint);
      if (
        directDist > 0.2 &&
        directDist <= maxBridgeDistMm + EPS &&
        !doesSegmentCollideExistingBridges(prev.endPoint, curr.startPoint, emittedBridges) &&
        isBridgeSegmentSafe(
          prev.endPoint,
          curr.startPoint,
          prevLastPartId,
          curr.partId,
          scene,
          maxBridgeDistMm,
        )
      ) {
        const bridgeSeg = {
          type: 'G01',
          from: clonePoint(prev.endPoint),
          to: clonePoint(curr.startPoint),
          isBridge: true,
        };
        prev.segments = [...prev.segments, bridgeSeg, ...curr.segments.map(cloneSegment)];
        prev.endPoint = clonePoint(curr.endPoint);
        prev.isClosed = false;
        prev.bridgedPartIds = [...(prev.bridgedPartIds ?? [prev.partId]), curr.partId];

        const bridgeEntry = {
          fromPartId: prevLastPartId,
          toPartId: curr.partId,
          from: clonePoint(bridgeSeg.from),
          to: clonePoint(bridgeSeg.to),
          length: Number(directDist.toFixed(1)),
          bridgeKind: 'standard',
        };
        bridges.push(bridgeEntry);
        emittedBridges.push({ from: bridgeEntry.from, to: bridgeEntry.to });
        continue;
      }

      // Bước 2: Tái neo cặp (prev, curr) qua khe 4 mm (kể cả chia cung lớn), đánh giá delta cả prevIn và nextStart
      const bPrev = boundsByPartId.get(prev.partId);
      const bCurr = boundsByPartId.get(curr.partId);
      const bboxClose =
        !bPrev ||
        !bCurr ||
        (bPrev.maxX + maxBridgeDistMm + 1 >= bCurr.minX &&
          bCurr.maxX + maxBridgeDistMm + 1 >= bPrev.minX &&
          bPrev.maxY + maxBridgeDistMm + 1 >= bCurr.minY &&
          bCurr.maxY + maxBridgeDistMm + 1 >= bPrev.minY);

      const canReanchorPair =
        bboxClose &&
        prev.isClosed &&
        curr.isClosed &&
        !prev.hasLeadInBridge &&
        !curr.hasLeadInBridge &&
        !prev.hasCustomStart &&
        !curr.hasCustomStart &&
        !(prev.bridgedPartIds?.length > 1);

      if (canReanchorPair) {
        const prevBefore = merged.length >= 2 ? merged[merged.length - 2].endPoint : ORIGIN_POINT;
        const nextContour = idx + 1 < contours.length ? contours[idx + 1] : null;
        let nextStartHint = nextContour ? nextContour.startPoint : null;
        if (!nextStartHint && ripCutEntry) {
          const fullRipHint = buildFullRipCutContour(ripCutEntry, curr.endPoint, maxY);
          nextStartHint = fullRipHint ? fullRipHint.startPoint : null;
        }

        // Nếu có nét xẻ khung / cắt tôn thừa nằm kẹp trên trục X trước/sau khe nối cầu,
        // dùng chính mốc thoát/vào của tác vụ đó làm hướng dẫn để không chọn cầu lệch hẳn biên Y.
        let prevGuide = prevBefore;
        let nextGuide = nextStartHint;
        if (extraGuideList.length > 0 && bPrev && bCurr) {
          const gapMidX =
            (Math.max(bPrev.minX, bCurr.minX) + Math.min(bPrev.maxX, bCurr.maxX)) / 2;
          let bestPrevX = prevBefore.x;
          let bestNextX = nextStartHint ? nextStartHint.x : Number.POSITIVE_INFINITY;
          for (const ex of extraGuideList) {
            const exEndX = ex.endPoint.x;
            if (exEndX > bestPrevX + 5 && exEndX < gapMidX - 5) {
              bestPrevX = exEndX;
              prevGuide = ex.endPoint;
            }
            const exStartX = ex.startPoint.x;
            if (nextStartHint && exStartX > gapMidX + 5 && exStartX < bestNextX - 5) {
              bestNextX = exStartX;
              nextGuide = ex.startPoint;
            }
          }
        }

        const isFirstSheetContour = merged.length === 1;
        const maxOriginDistForA = isFirstSheetContour
          ? computeOriginBestCleanDist(prev) + FIRST_PIERCE_MAX_EXTRA_ORIGIN_MM
          : Number.POSITIVE_INFINITY;

        const pair = findBestSafeBridgePair(prev, curr, maxBridgeDistMm, scene, emittedBridges, {
          prevBefore: prevGuide,
          nextStart: nextGuide,
          maxOriginDistForA,
        });
        if (
          pair &&
          (!isFirstSheetContour ||
            dist2D(ORIGIN_POINT, pair.candA.point) <= maxOriginDistForA + 0.1)
        ) {
          let nextStart = nextGuide;
          if (!nextStart && ripCutEntry) {
            const fullRip = buildFullRipCutContour(ripCutEntry, pair.candB.point, maxY);
            nextStart = fullRip ? fullRip.startPoint : null;
          }

          const beforeRapid =
            dist2D(prevGuide, prev.startPoint) +
            dist2D(prev.endPoint, curr.startPoint) +
            (nextStart ? dist2D(curr.endPoint, nextStart) : 0);
          const afterRapid =
            dist2D(prevGuide, pair.candA.point) +
            (nextStart ? dist2D(pair.candB.point, nextStart) : 0);
          const deltaRapid = afterRapid - beforeRapid;
          const deltaTotal = afterRapid + pair.dist - beforeRapid;

          if (deltaRapid <= 120 && deltaTotal <= 120) {
            const rePrev = buildRotatedClosedContour(prev, pair.candA.segIndex, pair.candA.offset, {
              partId: prev.partId,
              parentId: prev.parentId,
              nestingLevel: prev.nestingLevel,
              isNestedPart: prev.isNestedPart,
              partMinX: prev.partMinX,
              role: prev.role,
              applyGapAtEnd: prev.applyGapAtEnd,
            });
            const reCurr = buildRotatedClosedContour(curr, pair.candB.segIndex, pair.candB.offset, {
              partId: curr.partId,
              parentId: curr.parentId,
              nestingLevel: curr.nestingLevel,
              isNestedPart: curr.isNestedPart,
              partMinX: curr.partMinX,
              role: curr.role,
              applyGapAtEnd: curr.applyGapAtEnd,
            });
            const bridgeSeg = {
              type: 'G01',
              from: clonePoint(rePrev.endPoint),
              to: clonePoint(reCurr.startPoint),
              isBridge: true,
            };

            prev.startPoint = clonePoint(rePrev.startPoint);
            prev.endPoint = clonePoint(reCurr.endPoint);
            prev.segments = [...rePrev.segments, bridgeSeg, ...reCurr.segments];
            prev.isClosed = false;
            prev.bridgedPartIds = [...(prev.bridgedPartIds ?? [prev.partId]), curr.partId];

            const bridgeEntry = {
              fromPartId: prev.partId,
              toPartId: curr.partId,
              from: clonePoint(bridgeSeg.from),
              to: clonePoint(bridgeSeg.to),
              length: Number(pair.dist.toFixed(1)),
              bridgeKind: 'standard',
            };
            bridges.push(bridgeEntry);
            emittedBridges.push({ from: bridgeEntry.from, to: bridgeEntry.to });
            continue;
          }
        }
      }
    }

    merged.push({
      ...curr,
      segments: curr.segments.map(cloneSegment),
    });
  }

  return { contours: merged, bridges };
}

// ============================================================================
// BỘ LẬP LỊCH ĐỒNG BỘ CUỐN CHIẾU & SO SÁNH 2 DÒNG (TỆP GỐC VS TỐI ƯU)
// ============================================================================

function cloneRemnantTask(contour) {
  return {
    ...contour,
    startPoint: clonePoint(contour.startPoint),
    endPoint: clonePoint(contour.endPoint),
    segments: contour.segments.map(cloneSegment),
  };
}

function reverseRemnantTask(contour) {
  const reversedSegs = reverseSegments(contour.segments);
  return {
    ...contour,
    startPoint: clonePoint(reversedSegs[0].from),
    endPoint: clonePoint(reversedSegs[reversedSegs.length - 1].to),
    segments: reversedSegs,
  };
}

function orderReadyExtraTasks(tasks, cursor, nextTarget) {
  if (!tasks.length) return { ordered: [], endPos: cursor };
  if (tasks.length === 1) {
    const t = cloneRemnantTask(tasks[0]);
    if (t.preserveDirection) {
      return { ordered: [t], endPos: t.endPoint };
    }
    const rev = reverseRemnantTask(tasks[0]);
    const costFwd =
      dist2D(cursor, t.startPoint) + (nextTarget ? dist2D(t.endPoint, nextTarget) : 0);
    const costRev =
      dist2D(cursor, rev.startPoint) + (nextTarget ? dist2D(rev.endPoint, nextTarget) : 0);
    const chosen = costRev < costFwd ? rev : t;
    return { ordered: [chosen], endPos: chosen.endPoint };
  }

  const remaining = tasks.map(cloneRemnantTask);
  const ordered = [];
  let pos = cursor;

  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestRev = false;
    let bestScore = Number.POSITIVE_INFINITY;
    const isLast = remaining.length === 1;

    for (let i = 0; i < remaining.length; i += 1) {
      const c = remaining[i];
      const lookaheadFwd = isLast && nextTarget ? dist2D(c.endPoint, nextTarget) : 0;
      const scoreFwd = dist2D(pos, c.startPoint) + lookaheadFwd;
      if (scoreFwd < bestScore) {
        bestScore = scoreFwd;
        bestIdx = i;
        bestRev = false;
      }
      if (!c.preserveDirection) {
        const lookaheadRev = isLast && nextTarget ? dist2D(c.startPoint, nextTarget) : 0;
        const scoreRev = dist2D(pos, c.endPoint) + lookaheadRev;
        if (scoreRev < bestScore) {
          bestScore = scoreRev;
          bestIdx = i;
          bestRev = true;
        }
      }
    }

    const picked = remaining.splice(bestIdx, 1)[0];
    const finalTask = bestRev && !picked.preserveDirection ? reverseRemnantTask(picked) : picked;
    ordered.push(finalTask);
    pos = finalTask.endPoint;
  }

  return { ordered, endPos: pos };
}

function isExtraCycleRole(role) {
  return role === 'remnant_cut' || role === 'remnant_split' || role === 'frame_relief';
}

function computeTaskXSpan(contour) {
  if (
    Number.isFinite(contour.minX) &&
    Number.isFinite(contour.maxX) &&
    contour.maxX >= contour.minX
  ) {
    return { minX: contour.minX, maxX: contour.maxX };
  }
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  for (const seg of contour.segments || []) {
    if (seg.from.x < minX) minX = seg.from.x;
    if (seg.from.x > maxX) maxX = seg.from.x;
    if (seg.to.x < minX) minX = seg.to.x;
    if (seg.to.x > maxX) maxX = seg.to.x;
  }
  if (!Number.isFinite(minX)) {
    const sx = contour.startPoint?.x ?? 0;
    return { minX: sx, maxX: sx };
  }
  return { minX: round1(minX), maxX: round1(maxX) };
}

function rotateClosedExtraContour(contour, prevPoint, nextPoint = null, safeCutEnabled = true) {
  if (!contour.isClosed || contour.preserveDirection || !contour.segments?.length) {
    return cloneRemnantTask(contour);
  }
  const hasArc = contour.segments.some((s) => s.type === 'G02' || s.type === 'G03');
  if (hasArc) return cloneRemnantTask(contour);

  const pts = [contour.segments[0].from, ...contour.segments.map((s) => s.to)];
  if (pts.length < 4 || dist2D(pts[0], pts[pts.length - 1]) > 0.25) {
    return cloneRemnantTask(contour);
  }
  const ring = pts.slice(0, -1);
  let bestIdx = 0;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let i = 0; i < ring.length; i += 1) {
    const pt = ring[i];
    const backPen = safeCutEnabled && pt.x < prevPoint.x - 100 ? 5000 : 0;
    const score = dist2D(prevPoint, pt) + (nextPoint ? dist2D(pt, nextPoint) : 0) + backPen;
    if (score < bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  const rotated = [...ring.slice(bestIdx), ...ring.slice(0, bestIdx), ring[bestIdx]];
  const segments = [];
  for (let i = 0; i + 1 < rotated.length; i += 1) {
    segments.push({
      type: 'G01',
      from: clonePoint(rotated[i]),
      to: clonePoint(rotated[i + 1]),
    });
  }
  return {
    ...contour,
    startPoint: clonePoint(segments[0].from),
    endPoint: clonePoint(segments[segments.length - 1].to),
    segments,
  };
}

function pointToPolygonBoundaryDist2D(pt, polygon) {
  let best = Number.POSITIVE_INFINITY;
  const n = polygon.length;
  for (let i = 0; i < n; i += 1) {
    const d = pointToSegmentDist2D(pt, polygon[i], polygon[(i + 1) % n]);
    if (d < best) best = d;
  }
  return best;
}

function segmentEntersPartInterior2D(a, b, partGeo, marginMm = 2.0) {
  const { bounds, polygon } = partGeo;
  if (!bounds || !polygon || polygon.length < 3) return false;
  const minX = Math.min(a.x, b.x);
  const maxX = Math.max(a.x, b.x);
  const minY = Math.min(a.y, b.y);
  const maxY = Math.max(a.y, b.y);
  if (maxX < bounds.minX || minX > bounds.maxX || maxY < bounds.minY || minY > bounds.maxY) {
    return false;
  }
  const len = dist2D(a, b);
  if (len <= marginMm * 2) return false;
  const steps = Math.max(5, Math.ceil(len / 10));
  for (let k = 1; k < steps; k += 1) {
    const t = k / steps;
    if (Math.min(t, 1 - t) * len < marginMm) continue;
    const pt = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
    if (pt.x < bounds.minX || pt.x > bounds.maxX || pt.y < bounds.minY || pt.y > bounds.maxY) {
      continue;
    }
    if (isPointInPolygon(pt, polygon) && pointToPolygonBoundaryDist2D(pt, polygon) > marginMm) {
      return true;
    }
  }
  return false;
}

function buildSchedulePartGeoMap(remnantPlan, validation, baseContours) {
  const map = new Map();
  if (Array.isArray(remnantPlan?.partGeos) && remnantPlan.partGeos.length > 0) {
    for (const pg of remnantPlan.partGeos) {
      if ((pg.nestingLevel ?? 0) !== 0 || !pg.polygon?.length) continue;
      map.set(pg.id, pg);
    }
    if (map.size > 0) return map;
  }
  if (Array.isArray(validation?.parts) && validation.parts.length > 0) {
    for (const p of validation.parts) {
      if ((p.nestingLevel ?? 0) !== 0) continue;
      map.set(p.id, {
        id: p.id,
        nestingLevel: 0,
        bounds: p.bounds,
        polygon: sampleContourPoints(p.contour, 8),
      });
    }
    if (map.size > 0) return map;
  }
  for (const c of baseContours || []) {
    if (c.role !== 'part' || (c.nestingLevel ?? 0) !== 0 || c.partId == null || map.has(c.partId)) {
      continue;
    }
    const poly = sampleContourPoints(c, 8);
    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const pt of poly) {
      if (pt.x < minX) minX = pt.x;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.y > maxY) maxY = pt.y;
    }
    map.set(c.partId, {
      id: c.partId,
      nestingLevel: 0,
      bounds: { minX, maxX, minY, maxY },
      polygon: poly,
    });
  }
  return map;
}

function buildCutPartIdSetsBySlot(seq) {
  const slotSets = new Array(seq.length + 1);
  const currentCut = new Set();
  const splitCounts = new Map();
  for (let i = 0; i <= seq.length; i += 1) {
    slotSets[i] = new Set(currentCut);
    if (i < seq.length) {
      const c = seq[i];
      if (c.role === 'part') {
        if (c.isSplitChain) {
          const nextCnt = (splitCounts.get(c.partId) || 0) + 1;
          splitCounts.set(c.partId, nextCnt);
          if (nextCnt >= 2) currentCut.add(c.partId);
        } else if (Array.isArray(c.bridgedPartIds) && c.bridgedPartIds.length > 0) {
          for (const pid of c.bridgedPartIds) currentCut.add(pid);
        } else if (c.partId !== undefined && c.partId !== null) {
          currentCut.add(c.partId);
        }
      }
    }
  }
  return slotSets;
}

/**
 * BỘ LẬP LỊCH ĐỒNG BỘ CHU TRÌNH CẮT — HÀNG ĐỢI BÌNH ĐẲNG TRỤC X + KHÓA CẮT AN TOÀN:
 * - Coi từng đoạn cắt tôn thừa (remnant_cut), nét chia dọc (remnant_split) và nhát xẻ khung (frame_relief)
 *   là các chi tiết độc lập bình đẳng được chèn vào đúng vị trí theo tiến độ trục X.
 * - Khi safeCutEnabled = true: áp dụng khóa cứng cấm quay lùi không tải băng ngang vùng phôi đã cắt xong
 *   (kiểm tra 2D vào lòng phôi đã cắt + cấm giật lùi X > 80 mm), không cướp điểm mồi đầu xa gốc (0,0),
 *   và bảo toàn 100% thứ tự tương đối của các phôi / lỗ / đường chia dấu ngã.
 * - Tôn trọng tuyệt đối customStartPoints, Gap giữ phôi (hasMicroJoint), phôi nối cầu và phôi tách nửa.
 * - Khóa cứng chiều cắt (preserveDirection) từ trong ra biên ngoài và đường cắt đứt cuối tấm trọn vẹn.
 */
export function scheduleSynchronizedCycle(
  bodyContours,
  ripCutEntry,
  remnantPlan,
  maxY = remnantPlan?.scanBounds?.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
  options = {},
) {
  const base = Array.isArray(bodyContours) ? bodyContours.map(cloneRemnantTask) : [];
  const extras = remnantPlan?.cutContours || [];

  if (!extras.length) {
    const lastEnd = base.length > 0 ? base[base.length - 1].endPoint : ORIGIN_POINT;
    const fullRip = buildFullRipCutContour(ripCutEntry, lastEnd, maxY);
    return fullRip ? [...base, fullRip] : [...base];
  }

  const safeCutEnabled = options.safeCutEnabled ?? true;
  const allowReanchorParts = options.allowReanchorParts ?? true;
  const customStartPoints = options.customStartPoints || {};
  const partGeoMap = buildSchedulePartGeoMap(remnantPlan, options.validation, base);

  const canReanchorPartContour = (c) =>
    Boolean(
      allowReanchorParts &&
        c &&
        c.role === 'part' &&
        c.isClosed &&
        !c.hasCustomStart &&
        !c.hasMicroJoint &&
        !c.isSplitChain &&
        !c.hasLeadInBridge &&
        !((c.bridgedPartIds?.length ?? 0) > 1) &&
        !customStartPoints[c.partId],
    );

  const crossesAnyCutPart = (a, b, cutSet) => {
    if (!cutSet || cutSet.size === 0 || b.x >= a.x - 10) return false;
    for (const pid of cutSet) {
      const pg = partGeoMap.get(pid);
      if (pg && segmentEntersPartInterior2D(a, b, pg, 2.0)) {
        return true;
      }
    }
    return false;
  };

  // Sắp xếp toàn bộ tác vụ tôn thừa & xẻ khung tăng dần theo mốc X tiến vào -> maxX -> startY
  const sortedExtras = extras
    .map((task) => {
      const span = computeTaskXSpan(task);
      const sortX = task.preserveDirection ? task.startPoint.x : span.minX;
      return {
        task: cloneRemnantTask(task),
        span,
        sortX,
      };
    })
    .sort((a, b) => {
      if (Math.abs(a.sortX - b.sortX) > 1.0) return a.sortX - b.sortX;
      if (Math.abs(a.span.maxX - b.span.maxX) > 1.0) return a.span.maxX - b.span.maxX;
      return a.task.startPoint.y - b.task.startPoint.y;
    });

  const seq = [...base];
  const ripTarget = ripCutEntry
    ? {
        x: ripCutEntry.contour.startPoint.x,
        y: Math.min(ripCutEntry.contour.startPoint.y, ripCutEntry.contour.endPoint.y),
      }
    : null;
  const firstBodyPinned =
    base.length > 0 && Boolean(base[0].hasCustomStart || customStartPoints[base[0].partId]);
  const firstBodyOriginDist =
    base.length > 0 ? dist2D(ORIGIN_POINT, base[0].startPoint) : Number.POSITIVE_INFINITY;
  const firstBodyOriginLimit =
    base.length > 0 && base[0].role === 'part' && !firstBodyPinned
      ? computeOriginBestCleanDist(base[0]) + FIRST_PIERCE_MAX_EXTRA_ORIGIN_MM
      : firstBodyOriginDist + FIRST_PIERCE_MAX_EXTRA_ORIGIN_MM;
  let cachedFirstExtraOriginLimit = null;
  const getFirstExtraOriginLimit = () => {
    if (cachedFirstExtraOriginLimit !== null) return cachedFirstExtraOriginLimit;
    let firstStageMinOriginDist = Number.POSITIVE_INFINITY;
    const level0ValParts = (options.validation?.parts || []).filter(
      (p) => (p.nestingLevel ?? 0) === 0,
    );
    if (level0ValParts.length > 0) {
      const minStageX = Math.min(...level0ValParts.map((p) => p.bounds.minX));
      for (const p of level0ValParts) {
        if (p.bounds.minX <= minStageX + 0.2) {
          const c0 = findBestCleanStartOnContour(p.contour, ORIGIN_POINT);
          if (c0 && c0.distance < firstStageMinOriginDist) {
            firstStageMinOriginDist = c0.distance;
          }
        }
      }
    }
    cachedFirstExtraOriginLimit = Number.isFinite(firstStageMinOriginDist)
      ? Math.min(firstBodyOriginLimit, firstStageMinOriginDist + FIRST_PIERCE_MAX_EXTRA_ORIGIN_MM)
      : firstBodyOriginLimit;
    return cachedFirstExtraOriginLimit;
  };

  for (const { task, span } of sortedExtras) {
    const cutSets = buildCutPartIdSetsBySlot(seq);
    const spanX = span.maxX - span.minX;
    const isLongHorizontal = !task.isClosed && spanX >= 300;
    const isNarrowVertical = spanX <= 20;

    let bestSlot = -1;
    let bestVariant = null;
    let bestPrevReplacement = null;
    let bestTier = Number.POSITIVE_INFINITY;
    let bestCost = Number.POSITIVE_INFINITY;

    for (let s = 0; s <= seq.length; s += 1) {
      const prevContour = s > 0 ? seq[s - 1] : null;
      const nextContour = s < seq.length ? seq[s] : null;

      // Bảo vệ khối lỗ -> biên ngoài cùng 1 phôi: không chèn đoạn tôn thừa ngang dài chen vào giữa;
      // chỉ cho phép nét xẻ dọc mảnh (như frame_relief X=1190 trên 17518.CNC) nằm giữa 2 lỗ liên tiếp.
      const insideSamePartHoleBlock =
        prevContour &&
        nextContour &&
        ((prevContour.role === 'hole' &&
          nextContour.role === 'hole' &&
          prevContour.parentId === nextContour.parentId) ||
          (prevContour.role === 'hole' &&
            nextContour.role === 'part' &&
            nextContour.partId === prevContour.parentId));
      if (insideSamePartHoleBlock) {
        if (!isNarrowVertical) continue;
        const loHoleX = Math.min(prevContour.endPoint.x, nextContour.startPoint.x);
        const hiHoleX = Math.max(prevContour.endPoint.x, nextContour.startPoint.x);
        const taskX = task.startPoint.x;
        if (taskX < loHoleX - 15 || taskX > hiHoleX + 15) continue;
      }

      const basePrevPt = prevContour ? prevContour.endPoint : ORIGIN_POINT;
      const nextPt = nextContour ? nextContour.startPoint : ripTarget;
      const nextIsExtra = nextContour ? isExtraCycleRole(nextContour.role) : false;
      const cutSet = cutSets[s];

      const variants = [];
      if (task.isClosed && !task.preserveDirection) {
        variants.push(rotateClosedExtraContour(task, basePrevPt, nextPt, safeCutEnabled));
      } else {
        variants.push(cloneRemnantTask(task));
        if (!task.preserveDirection && (!safeCutEnabled || !isLongHorizontal)) {
          variants.push(reverseRemnantTask(task));
        }
      }

      const prevBeforePt = s >= 2 ? seq[s - 2].endPoint : ORIGIN_POINT;
      const prevCanReanchor = Boolean(prevContour && canReanchorPartContour(prevContour));

      for (const v of variants) {
        // Thử cả phương án giữ nguyên prevContour, tái neo prevContour (phôi), hoặc đảo prevContour mở không khóa chiều
        const prevCandidates = [{ contour: null, pt: basePrevPt, prevDelta: 0, extraTier: 0 }];
        const isPrevFirst = s - 1 === 0;
        if (
          prevCanReanchor &&
          (isPrevFirst || Math.abs(v.startPoint.x - basePrevPt.x) <= 2200)
        ) {
          const prevOriginLimit = isPrevFirst
            ? computeOriginBestCleanDist(prevContour) + FIRST_PIERCE_MAX_EXTRA_ORIGIN_MM
            : Number.POSITIVE_INFINITY;
          const prevHadBackJump = prevContour.startPoint.x < prevBeforePt.x - 150;

          const reanchorProbes = [v.startPoint];
          if (isPrevFirst && v.startPoint.y > 50) {
            reanchorProbes.push({
              x: 0,
              y: Math.min(prevOriginLimit - 5, v.startPoint.y),
            });
            reanchorProbes.push({
              x: 0,
              y: Math.min(prevOriginLimit * 0.6, v.startPoint.y),
            });
          }

          for (const probe of reanchorProbes) {
            const rePrev = reanchorContourAtCleanG01(prevContour, probe, {
              partId: prevContour.partId,
              parentId: prevContour.parentId,
              nestingLevel: prevContour.nestingLevel,
              isNestedPart: prevContour.isNestedPart,
              partMinX: prevContour.partMinX,
              role: prevContour.role,
              applyGapAtEnd: prevContour.applyGapAtEnd,
            });
            if (dist2D(rePrev.endPoint, basePrevPt) < 1.0) continue;
            if (isPrevFirst && dist2D(ORIGIN_POINT, rePrev.startPoint) > prevOriginLimit + 0.1) {
              continue;
            }
            let extraTier = 0;
            if (safeCutEnabled) {
              if (crossesAnyCutPart(prevBeforePt, rePrev.startPoint, cutSets[s - 1])) {
                continue;
              }
              if (!prevHadBackJump && rePrev.startPoint.x < prevBeforePt.x - 150) {
                extraTier = 100;
              }
            }
            const prevDelta =
              dist2D(prevBeforePt, rePrev.startPoint) - dist2D(prevBeforePt, prevContour.startPoint);
            prevCandidates.push({ contour: rePrev, pt: rePrev.endPoint, prevDelta, extraTier });
          }
        }

        if (
          prevContour &&
          isExtraCycleRole(prevContour.role) &&
          !prevContour.preserveDirection &&
          !prevContour.isClosed
        ) {
          const revPrev = reverseRemnantTask(prevContour);
          const revOriginDist = dist2D(ORIGIN_POINT, revPrev.startPoint);
          const breaksFirstOriginGuard =
            isPrevFirst &&
            (firstBodyPinned || revOriginDist > getFirstExtraOriginLimit() - 0.1);
          const revCrossesIn =
            safeCutEnabled && crossesAnyCutPart(prevBeforePt, revPrev.startPoint, cutSets[s - 1]);
          const revSevereBackIn =
            safeCutEnabled && s >= 2 && revPrev.startPoint.x < prevBeforePt.x - 100;
          if (!breaksFirstOriginGuard && !revCrossesIn && !revSevereBackIn) {
            const prevDelta =
              dist2D(prevBeforePt, revPrev.startPoint) -
              dist2D(prevBeforePt, prevContour.startPoint);
            const revExtraTier =
              safeCutEnabled &&
              s >= 2 &&
              revPrev.startPoint.x < prevBeforePt.x - SAFE_MAX_EXTRA_BACKTRACK_X_MM
                ? 20
                : 0;
            prevCandidates.push({
              contour: revPrev,
              pt: revPrev.endPoint,
              prevDelta,
              extraTier: revExtraTier,
            });
          }
        }

        for (const pc of prevCandidates) {
          const prevPt = pc.pt;
          const dxIn = v.startPoint.x - prevPt.x;
          const dxOut = nextPt ? nextPt.x - v.endPoint.x : 0;

          const maxFirstExtraDist =
            s === 0 ? Math.min(getFirstExtraOriginLimit(), firstBodyOriginDist + 10) : 0;
          const stealsOriginFirst =
            s === 0 &&
            (firstBodyPinned || dist2D(ORIGIN_POINT, v.startPoint) > maxFirstExtraDist + 0.1);

          let tier = (stealsOriginFirst ? 5000 : 0) + (pc.extraTier || 0);
          if (safeCutEnabled) {
            const crossIn = crossesAnyCutPart(prevPt, v.startPoint, cutSet);
            const crossOut = nextPt ? crossesAnyCutPart(v.endPoint, nextPt, cutSet) : false;
            const severeBackIn = s > 0 && dxIn < -100;
            const mildBackIn = !severeBackIn && s > 0 && dxIn < -SAFE_MAX_EXTRA_BACKTRACK_X_MM;
            const backOutExtra = nextIsExtra && dxOut < -SAFE_MAX_EXTRA_BACKTRACK_X_MM;
            const severeBackOutBody = !nextIsExtra && nextPt && dxOut < -400;
            const mildBackOutBody = !severeBackOutBody && !nextIsExtra && nextPt && dxOut < -150;

            if (crossIn || crossOut) tier += 1000;
            if (severeBackIn) tier += 200;
            else if (mildBackIn) tier += 20;
            if (backOutExtra) tier += 200;
            if (severeBackOutBody) tier += 80;
            else if (mildBackOutBody) tier += 40;
          }

          const direct = nextPt ? dist2D(basePrevPt, nextPt) : 0;
          const detour =
            pc.prevDelta +
            dist2D(prevPt, v.startPoint) +
            (nextPt ? dist2D(v.endPoint, nextPt) : 0) -
            direct;
          const revCutPen = safeCutEnabled && v.endPoint.x < v.startPoint.x - 10 ? 300 : 0;
          const cost = detour + revCutPen;

          if (tier < bestTier || (tier === bestTier && cost < bestCost - 0.1)) {
            bestTier = tier;
            bestCost = cost;
            bestSlot = s;
            bestVariant = v;
            bestPrevReplacement = pc.contour;
          }
        }
      }
    }

    if (bestSlot >= 0 && bestVariant) {
      if (bestPrevReplacement && bestSlot > 0) {
        seq[bestSlot - 1] = bestPrevReplacement;
      }
      seq.splice(bestSlot, 0, bestVariant);
    }
  }

  // Hậu tinh chỉnh điểm mở cắt cho các phôi kín độc lập (i >= 1, bỏ qua customStartPoints/Gap/nối cầu/tách nửa)
  // và tối ưu lại đỉnh mở cắt của mảng tôn thừa kín độc lập giữa prevPt và nextPt
  if (allowReanchorParts && seq.length > 1) {
    const cutSetsPost = buildCutPartIdSetsBySlot(seq);
    for (let pass = 0; pass < 2; pass += 1) {
      for (let i = 1; i < seq.length; i += 1) {
        const c = seq[i];
        const prevPt = seq[i - 1].endPoint;
        const nextContour = i + 1 < seq.length ? seq[i + 1] : null;
        const nextPt = nextContour ? nextContour.startPoint : ripTarget;
        if (!nextPt) continue;

        if (isExtraCycleRole(c.role) && c.isClosed && !c.preserveDirection) {
          const rot = rotateClosedExtraContour(c, prevPt, nextPt, safeCutEnabled);
          const curScore = dist2D(prevPt, c.startPoint) + dist2D(c.endPoint, nextPt);
          const rotScore = dist2D(prevPt, rot.startPoint) + dist2D(rot.endPoint, nextPt);
          if (
            rotScore < curScore - 0.5 &&
            (!safeCutEnabled ||
              (!crossesAnyCutPart(prevPt, rot.startPoint, cutSetsPost[i]) &&
                !crossesAnyCutPart(rot.endPoint, nextPt, cutSetsPost[i + 1]) &&
                rot.startPoint.x >= prevPt.x - 100))
          ) {
            seq[i] = rot;
          }
          continue;
        }

        if (!canReanchorPartContour(c)) continue;
        const nextIsExtra = nextContour ? isExtraCycleRole(nextContour.role) : false;
        const hadBackJump = c.startPoint.x < prevPt.x - 150;

        const probes = [
          prevPt,
          nextPt,
          { x: (prevPt.x + nextPt.x) / 2, y: (prevPt.y + nextPt.y) / 2 },
        ];
        let bestContour = c;
        let bestScore = dist2D(prevPt, c.startPoint) + dist2D(c.endPoint, nextPt);

        for (const probe of probes) {
          const cand = reanchorContourAtCleanG01(c, probe, {
            partId: c.partId,
            parentId: c.parentId,
            nestingLevel: c.nestingLevel,
            isNestedPart: c.isNestedPart,
            partMinX: c.partMinX,
            role: c.role,
            applyGapAtEnd: c.applyGapAtEnd,
          });
          if (safeCutEnabled) {
            if (!hadBackJump && cand.startPoint.x < prevPt.x - 150) continue;
            if (crossesAnyCutPart(prevPt, cand.startPoint, cutSetsPost[i])) continue;
            if (crossesAnyCutPart(cand.endPoint, nextPt, cutSetsPost[i + 1])) continue;
            if (nextIsExtra && nextPt.x < cand.endPoint.x - SAFE_MAX_EXTRA_BACKTRACK_X_MM) {
              continue;
            }
          }
          const score = dist2D(prevPt, cand.startPoint) + dist2D(cand.endPoint, nextPt);
          if (score < bestScore - 0.5) {
            bestScore = score;
            bestContour = cand;
          }
        }
        seq[i] = bestContour;
      }
    }
  }

  const lastEnd = seq.length > 0 ? seq[seq.length - 1].endPoint : ORIGIN_POINT;
  const fullRipCut = buildFullRipCutContour(ripCutEntry, lastEnd, maxY);
  if (fullRipCut) {
    seq.push(fullRipCut);
  }

  return seq;
}

function buildRemnantTravelMetrics(fullMetrics, baseMetrics, remnantPlan) {
  const addedRapidDistance = Math.max(
    0,
    round1(fullMetrics.rapidDistance - baseMetrics.rapidDistance),
  );
  const cutDistance = round1(remnantPlan.totalExtraCutLengthMm || 0);
  const totalAddedDistance = Math.max(
    cutDistance,
    round1(fullMetrics.totalDistance - baseMetrics.totalDistance),
  );
  return {
    cutDistance,
    remnantCutDistance: round1(remnantPlan.remnantCutLengthMm || 0),
    reliefCutDistance: round1(remnantPlan.reliefCutLengthMm || 0),
    addedRapidDistance,
    totalAddedDistance,
    pierceCount: remnantPlan.cutContours.length,
    fullRapidDistance: fullMetrics.rapidDistance,
    fullTotalDistance: fullMetrics.totalDistance,
  };
}

function buildRemnantOptionsFromPathOptions(options = {}, fallbackMode = REMNANT_MODES.OFF) {
  return {
    remnantMode: options.remnantMode ?? fallbackMode,
    maxY: options.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
    actualSheetWidthMm: options.actualSheetWidthMm,
    edgeSeekOffsetY: options.edgeSeekOffsetY,
    edgeSeekOffsetX: options.edgeSeekOffsetX,
    overcutMm: options.overcutMm,
    clampYToZero: options.clampYToZero,
    clampXToZero: options.clampXToZero,
    clearanceMm: options.remnantClearanceMm,
    minShortMm: options.remnantMinShortMm ?? options.remnantMinYMm,
    minLongMm: options.remnantMinLongMm ?? options.remnantMinXMm,
    maxSegmentLengthMm: options.remnantMaxSegmentLengthMm,
    smallPartMaxXMm: options.smallPartMaxXMm,
    smallPartBothMaxMm: options.smallPartBothMaxMm ?? options.smallPartBothLtMm,
    customRects: options.customRemnantRects,
  };
}

function measureScheduledProgram(
  program,
  bodyContours,
  ripCutEntry,
  remnantPlan,
  maxY = remnantPlan?.scanBounds?.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
  scheduleOptions = {},
) {
  if (
    remnantPlan &&
    remnantPlan.effectiveMode !== REMNANT_MODES.OFF &&
    remnantPlan.cutContours?.length > 0
  ) {
    const scheduled = scheduleSynchronizedCycle(
      bodyContours,
      ripCutEntry,
      remnantPlan,
      maxY,
      scheduleOptions,
    );
    return computeProgramMetrics({ ...program, contours: scheduled });
  }
  const lastEnd =
    bodyContours.length > 0 ? bodyContours[bodyContours.length - 1].endPoint : ORIGIN_POINT;
  const fullRip = buildFullRipCutContour(ripCutEntry, lastEnd, maxY);
  const full = fullRip ? [...bodyContours, fullRip] : bodyContours;
  return computeProgramMetrics({ ...program, contours: full });
}

/**
 * Chạy tối ưu đường cắt theo chế độ Tối Ưu duy nhất.
 * Thứ tự bất biến (Lát 3C-4):
 * 1) Tính Tôn thừa giữ lại (Tầng 1) TRƯỚC -> nạp toàn bộ đa giác tôn thừa vào cảnh va chạm cầu nối.
 * 2) Tối ưu thứ tự phôi/lỗ -> áp dụng Gap giữ phôi.
 * 3) Áp dụng Cầu nối kiêm chẻ xương (<= 300 mm, bỏ qua phôi Gap, cấm chạm tôn thừa < 1 mm) rồi Cắt nối cầu thường.
 * 4) Hoàn tất Bảo toàn Khung chữ L (Tầng 2) chỉ cho các túi đặc nặng >= 0.15 m² chưa nối cầu qua được -> ghép cuốn chiếu.
 */
export function optimizeCuttingPath(program, options = {}) {
  if (!program || !Array.isArray(program.contours)) {
    throw new TypeError('Chương trình CNC đầu vào không hợp lệ.');
  }

  const holeCutMode = normalizeHoleCutMode(options);
  const safeCutEnabled = options.safeCutEnabled ?? CNC_GUARDRAILS.SAFE_CUT_DEFAULT;
  const splitHalfMinSavingPerPierceMm =
    options.splitHalfMinSavingPerPierceMm ?? CNC_GUARDRAILS.SPLIT_HALF_MIN_SAVING_PER_PIERCE_MM;
  const microJointEnabled =
    options.microJointEnabled ?? CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.ENABLED;
  const microJointMm = options.microJointMm ?? CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.DEFAULT_MM;
  const bridgeCutEnabled =
    options.bridgeCutEnabled ?? CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.ENABLED;
  const bridgeMaxDistanceMm =
    options.bridgeMaxDistanceMm ?? CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.MAX_DISTANCE_MM;
  const skeletonBridgeMaxDistanceMm =
    options.skeletonBridgeMaxDistanceMm ??
    CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.SKELETON_BRIDGE_MAX_DISTANCE_MM;
  const customStartPoints = options.customStartPoints || {};

  const validation =
    options.precomputedValidation ??
    validateSheet(program, {
      maxY: options.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
      excludeRipCutFromYCheck: true,
    });
  const sheetBounds = computeSheetBounds(program.contours);
  const activeMicroJointPartIds = resolveActiveMicroJointIds(validation, {
    microJointEnabled,
    smallPartMaxXMm: options.smallPartMaxXMm,
    smallPartBothMaxMm: options.smallPartBothMaxMm ?? options.smallPartBothLtMm,
    microJointOverrides: options.microJointOverrides,
  });
  const activeBridgePartIds = resolveActiveBridgePartIds(validation, {
    bridgeCutEnabled,
    bridgeCutOverrides: options.bridgeCutOverrides,
  });

  // 1. KHÓA THỨ TỰ: Tính Tôn thừa giữ lại (Tầng 1) TRƯỚC khi tính cầu nối
  const remnantMode = options.remnantMode ?? REMNANT_MODES.OFF;
  let tier1Plan = options.tier1Plan ?? null;
  let externalRemnantPlan = options.remnantPlan ?? null;
  if (!tier1Plan && !externalRemnantPlan && remnantMode && remnantMode !== REMNANT_MODES.OFF) {
    tier1Plan = computeTier1RemnantPlan(
      validation,
      buildRemnantOptionsFromPathOptions(options, remnantMode),
    );
  }

  const keepPolysForBridge = tier1Plan
    ? (tier1Plan.keepOuterPolygons ?? [])
    : externalRemnantPlan
      ? (externalRemnantPlan.keepOuterPolygons ??
        (externalRemnantPlan.polygons || []).filter((p) => p.kind !== 'in_hole'))
      : [];

  const bridgeScene =
    options.precomputedBridgeScene ?? buildBridgeSceneGeometry(validation, keepPolysForBridge);

  const startPos = ORIGIN_POINT;
  const endTarget = validation.ripCut
    ? { x: validation.ripCut.contour.startPoint.x, y: 0 }
    : { x: round1(sheetBounds.maxX), y: 0 };

  const sheetMaxY = options.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM;
  const rootNodes = buildProductionTree(validation);
  const ctx = {
    holeCutMode,
    splitHalfMinSavingPerPierceMm,
    bridgeMaxDistanceMm,
    customStartPoints,
    maxY: sheetMaxY,
  };

  const bodyContours = safeCutEnabled
    ? optimizeSafeCutDP(rootNodes, validation.ripCut, startPos, endTarget, ctx)
    : optimizeFreeOrder(rootNodes, validation.ripCut, startPos, endTarget, ctx);

  // 2. Áp dụng Gap giữ phôi
  const { contours: afterGap, microJoints } = applyMicroJoints(
    bodyContours,
    activeMicroJointPartIds,
    microJointMm,
  );

  // 3. Áp dụng Cầu nối kiêm chẻ xương (<= 300 mm) rồi Cắt nối cầu thường (<= 25 mm)
  // Cả 2 đều dùng chung bridgeScene (cấm chạm tôn thừa < 1.0 mm) & bỏ qua tuyệt đối phôi có Gap giữ phôi
  let afterBridge = afterGap;
  let bridges = [];
  let handledPocketIds = new Set();

  if (activeBridgePartIds.size > 0) {
    const skelRes = tier1Plan
      ? planAndApplySkeletonBridges(
          afterGap,
          validation,
          activeMicroJointPartIds,
          tier1Plan,
          bridgeScene,
          { skeletonBridgeMaxDistanceMm, safeCutEnabled, activeBridgePartIds },
        )
      : { contours: afterGap, bridges: [], handledPocketIds: new Set() };
    handledPocketIds = skelRes.handledPocketIds;

    const bridgeGuideExtras = tier1Plan
      ? [...(tier1Plan.remnantContours ?? []), ...(tier1Plan._topStripReliefContours ?? [])]
      : externalRemnantPlan?.cutContours ?? [];

    const stdRes = applyBridgeCuts(
      skelRes.contours,
      validation,
      activeMicroJointPartIds,
      bridgeMaxDistanceMm,
      validation.ripCut,
      bridgeScene,
      skelRes.bridges,
      sheetMaxY,
      activeBridgePartIds,
      bridgeGuideExtras,
    );
    afterBridge = stdRes.contours;
    bridges = [...skelRes.bridges, ...stdRes.bridges];
  }

  // Chu trình nền (phôi + lỗ + đường chia + nối cầu + cắt đứt cuối tấm trọn vẹn)
  const baseLastEnd =
    afterBridge.length > 0 ? afterBridge[afterBridge.length - 1].endPoint : ORIGIN_POINT;
  const baseRipCut = buildFullRipCutContour(validation.ripCut, baseLastEnd, sheetMaxY);
  const baseContours = (baseRipCut ? [...afterBridge, baseRipCut] : afterBridge).map((c, idx) => ({
    ...c,
    id: idx + 1,
  }));
  const baseProgram = {
    ...program,
    contours: baseContours,
  };
  const baseMetrics = computeProgramMetrics(baseProgram);

  // 4. Hoàn tất Bảo toàn Khung chữ L (Tầng 2) chỉ cho túi đặc nặng >= 0.15 m² chưa nối cầu qua được
  const remnantPlan = tier1Plan
    ? finalizeTier2RemnantPlan(tier1Plan, validation, { handledPocketIds })
    : externalRemnantPlan;

  let optimizedProgram = baseProgram;
  let fullMetrics = baseMetrics;
  let remnantTravelMetrics = null;

  if (
    remnantPlan &&
    remnantPlan.effectiveMode !== REMNANT_MODES.OFF &&
    remnantPlan.cutContours?.length > 0
  ) {
    const scheduled = scheduleSynchronizedCycle(
      afterBridge,
      validation.ripCut,
      remnantPlan,
      sheetMaxY,
      {
        safeCutEnabled,
        validation,
        customStartPoints,
        allowReanchorParts: true,
      },
    );
    const finalContours = scheduled.map((c, idx) => ({
      ...c,
      id: idx + 1,
    }));
    optimizedProgram = {
      ...program,
      contours: finalContours,
    };
    fullMetrics = computeProgramMetrics(optimizedProgram);
    remnantTravelMetrics = buildRemnantTravelMetrics(fullMetrics, baseMetrics, remnantPlan);
  }

  return {
    mode: OPTIMIZE_MODES.OPTIMAL,
    holeCutMode,
    program: optimizedProgram,
    baseProgram,
    /** metrics phản ánh đúng chương trình xuất thực tế (gồm cả tôn thừa nếu đang bật). */
    metrics: fullMetrics,
    baseMetrics,
    fullMetrics,
    remnantTravelMetrics,
    microJoints,
    bridges,
    remnantPlan,
    activeMicroJointPartIds: Array.from(activeMicroJointPartIds),
    activeBridgePartIds: Array.from(activeBridgePartIds),
  };
}

function pickBestComboInBranch(combos) {
  const tieMm = CNC_GUARDRAILS.AUTO_PILOT_DEFAULTS.TIE_BREAK_MM;
  const tieRatio = CNC_GUARDRAILS.AUTO_PILOT_DEFAULTS.TIE_BREAK_RATIO;
  const pierceWeightMm = CNC_GUARDRAILS.AUTO_PILOT_DEFAULTS.PIERCE_WEIGHT_MM;

  const scoreOf = (c) => c.metrics.totalDistance + pierceWeightMm * c.metrics.pierceCount;

  let minScore = Number.POSITIVE_INFINITY;
  for (const c of combos) {
    const sc = scoreOf(c);
    if (sc < minScore) minScore = sc;
  }
  const tieTol = Math.max(tieMm, minScore * tieRatio);
  const finalists = combos.filter((c) => scoreOf(c) <= minScore + tieTol);
  finalists.sort((a, b) => {
    if (a.metrics.pierceCount !== b.metrics.pierceCount) {
      return a.metrics.pierceCount - b.metrics.pierceCount;
    }
    const aHoleRank = a.holeCutMode === HOLE_CUT_MODES.BEFORE ? 0 : 1;
    const bHoleRank = b.holeCutMode === HOLE_CUT_MODES.BEFORE ? 0 : 1;
    if (aHoleRank !== bHoleRank) return aHoleRank - bHoleRank;
    const aBrRank = a.bridgeCutEnabled ? 1 : 0;
    const bBrRank = b.bridgeCutEnabled ? 1 : 0;
    if (aBrRank !== bBrRank) return aBrRank - bBrRank;
    return a.metrics.totalDistance - b.metrics.totalDistance;
  });
  return finalists[0];
}

/**
 * AUTO-PILOT ĐÁNH GIÁ ĐỦ 8 TỔ HỢP SAU KHI GHÉP TÔN THỪA CUỐN CHIẾU (LÁT 3C-4):
 * Cắt An Toàn (Bật/Tắt) × Lỗ (Trước/Sau) × Cắt nối cầu (Bật/Tắt)
 * - Tính Tầng 1 Tôn thừa & cảnh va chạm cầu nối đúng 1 lần; cache nhát xẻ Tầng 2 theo pocket.id
 *   và cặp hình học Cầu nối kiêm chẻ xương để chấm đủ 8 tổ hợp cực nhanh trên lô 15–20 tệp.
 * - Mỗi tổ hợp chấm theo tổng quãng đường thực tế SAU KHI ghép tôn thừa cuốn chiếu + trọng số mồi (120 mm/mồi).
 * - Tự động bật Gap giữ phôi nếu tấm có >= 1 chi tiết thỏa ngưỡng phôi nhỏ; ngược lại giữ Tắt.
 * - CHỈ tự động tắt Cắt An Toàn nếu bestUnsafe giảm thêm >= unsafeMinExtraGainPct (mặc định 3%) so với bestSafe.
 */
export function autoPilotOptimizeSheet(program, options = {}) {
  if (!program || !Array.isArray(program.contours)) {
    throw new TypeError('Chương trình CNC đầu vào không hợp lệ.');
  }

  const rawUnsafeMinPct =
    options.unsafeMinExtraGainPct ?? options.autoPilotUnsafeMinGainPct;
  const unsafeMinExtraGainPct = Number.isFinite(Number(rawUnsafeMinPct))
    ? Math.max(0, Number(rawUnsafeMinPct))
    : CNC_GUARDRAILS.AUTO_PILOT_DEFAULTS.UNSAFE_MIN_EXTRA_GAIN_PCT;
  const splitHalfMinSavingPerPierceMm =
    options.splitHalfMinSavingPerPierceMm ?? CNC_GUARDRAILS.SPLIT_HALF_MIN_SAVING_PER_PIERCE_MM;
  const microJointMm = options.microJointMm ?? CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.DEFAULT_MM;
  const bridgeMaxDistanceMm =
    options.bridgeMaxDistanceMm ?? CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.MAX_DISTANCE_MM;
  const skeletonBridgeMaxDistanceMm =
    options.skeletonBridgeMaxDistanceMm ??
    CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.SKELETON_BRIDGE_MAX_DISTANCE_MM;
  const smallPartMaxXMm =
    options.smallPartMaxXMm ?? CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.AUTO_MAX_X_MM;
  const smallPartBothMaxMm =
    options.smallPartBothMaxMm ??
    options.smallPartBothLtMm ??
    CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.AUTO_BOTH_MAX_MM;
  const remnantMode = options.remnantMode ?? CNC_GUARDRAILS.REMNANT_DEFAULTS.MODE;

  const validation =
    options.precomputedValidation ??
    validateSheet(program, {
      maxY: options.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
      excludeRipCutFromYCheck: true,
    });
  const sheetBounds = computeSheetBounds(program.contours);
  const smallPartIds = detectSmallPartIds(validation.parts, {
    smallPartMaxXMm,
    smallPartBothMaxMm,
  });
  const autoMicroJointEnabled = smallPartIds.size > 0;
  const activeGapIds = autoMicroJointEnabled ? smallPartIds : new Set();

  // Tính Tầng 1 Tôn thừa, cảnh va chạm & Tầng 2 nền đúng 1 lần (cache theo pocket.id cho 8 tổ hợp)
  const tier1Plan =
    remnantMode && remnantMode !== REMNANT_MODES.OFF
      ? computeTier1RemnantPlan(
          validation,
          buildRemnantOptionsFromPathOptions(options, remnantMode),
        )
      : null;
  const tier2NoBridge = tier1Plan ? finalizeTier2RemnantPlan(tier1Plan, validation) : null;
  const bridgeScene = buildBridgeSceneGeometry(
    validation,
    tier1Plan?.keepOuterPolygons ?? [],
  );

  const startPos = ORIGIN_POINT;
  const endTarget = validation.ripCut
    ? { x: validation.ripCut.contour.startPoint.x, y: 0 }
    : { x: round1(sheetBounds.maxX), y: 0 };

  const sheetMaxY = options.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM;
  const rootNodes = buildProductionTree(validation);
  const hasHoles = (validation.holes?.length || 0) > 0;

  const evaluatePairForMode = (safeCutEnabled, holeCutMode, cachedSafeBody = null) => {
    const ctx = {
      holeCutMode,
      splitHalfMinSavingPerPierceMm,
      bridgeMaxDistanceMm,
      customStartPoints: {},
      maxY: sheetMaxY,
    };
    const body = safeCutEnabled
      ? optimizeSafeCutDP(rootNodes, validation.ripCut, startPos, endTarget, ctx)
      : optimizeFreeOrder(rootNodes, validation.ripCut, startPos, endTarget, ctx, cachedSafeBody);

    const { contours: afterGap } = applyMicroJoints(body, activeGapIds, microJointMm);
    const schedOpts = { safeCutEnabled, validation, customStartPoints: {}, allowReanchorParts: true };
    const noBridgeMetrics = measureScheduledProgram(
      program,
      afterGap,
      validation.ripCut,
      tier2NoBridge,
      sheetMaxY,
      schedOpts,
    );

    const skelRes = tier1Plan
      ? planAndApplySkeletonBridges(
          afterGap,
          validation,
          activeGapIds,
          tier1Plan,
          bridgeScene,
          { skeletonBridgeMaxDistanceMm, safeCutEnabled },
        )
      : { contours: afterGap, bridges: [], handledPocketIds: new Set() };

    const bridgeGuideExtras = tier1Plan
      ? [...(tier1Plan.remnantContours ?? []), ...(tier1Plan._topStripReliefContours ?? [])]
      : [];

    const stdRes = applyBridgeCuts(
      skelRes.contours,
      validation,
      activeGapIds,
      bridgeMaxDistanceMm,
      validation.ripCut,
      bridgeScene,
      skelRes.bridges,
      sheetMaxY,
      null,
      bridgeGuideExtras,
    );
    const allBridges = [...skelRes.bridges, ...stdRes.bridges];
    const tier2WithBridge =
      tier1Plan && skelRes.handledPocketIds.size > 0
        ? finalizeTier2RemnantPlan(tier1Plan, validation, {
            handledPocketIds: skelRes.handledPocketIds,
          })
        : tier2NoBridge;

    const bridgeMetrics =
      allBridges.length > 0
        ? measureScheduledProgram(
            program,
            stdRes.contours,
            validation.ripCut,
            tier2WithBridge,
            sheetMaxY,
            schedOpts,
          )
        : noBridgeMetrics;

    return {
      body,
      noBridge: {
        safeCutEnabled,
        holeCutMode,
        bridgeCutEnabled: false,
        metrics: noBridgeMetrics,
        bridgeCount: 0,
        skeletonBridgeCount: 0,
      },
      withBridge: {
        safeCutEnabled,
        holeCutMode,
        bridgeCutEnabled: true,
        metrics: bridgeMetrics,
        bridgeCount: allBridges.length,
        skeletonBridgeCount: skelRes.bridges.length,
      },
    };
  };

  // Đánh giá đủ 8 tổ hợp (bỏ chạy lặp 'after' khi tấm có 0 lỗ vì kết quả đồng nhất 100%)
  const safeBefore = evaluatePairForMode(true, HOLE_CUT_MODES.BEFORE);
  const unsafeBefore = evaluatePairForMode(false, HOLE_CUT_MODES.BEFORE, safeBefore.body);

  let safeAfter;
  let unsafeAfter;
  if (hasHoles) {
    safeAfter = evaluatePairForMode(true, HOLE_CUT_MODES.AFTER);
    unsafeAfter = evaluatePairForMode(false, HOLE_CUT_MODES.AFTER, safeAfter.body);
  } else {
    safeAfter = {
      noBridge: { ...safeBefore.noBridge, holeCutMode: HOLE_CUT_MODES.AFTER },
      withBridge: { ...safeBefore.withBridge, holeCutMode: HOLE_CUT_MODES.AFTER },
    };
    unsafeAfter = {
      noBridge: { ...unsafeBefore.noBridge, holeCutMode: HOLE_CUT_MODES.AFTER },
      withBridge: { ...unsafeBefore.withBridge, holeCutMode: HOLE_CUT_MODES.AFTER },
    };
  }

  const safeCombos = [
    safeBefore.noBridge,
    safeBefore.withBridge,
    safeAfter.noBridge,
    safeAfter.withBridge,
  ];
  const unsafeCombos = [
    unsafeBefore.noBridge,
    unsafeBefore.withBridge,
    unsafeAfter.noBridge,
    unsafeAfter.withBridge,
  ];

  const bestSafe = pickBestComboInBranch(safeCombos);
  const bestUnsafe = pickBestComboInBranch(unsafeCombos);

  const unsafeExtraGainPct =
    bestSafe.metrics.totalDistance > 0
      ? Number(
          (
            ((bestSafe.metrics.totalDistance - bestUnsafe.metrics.totalDistance) /
              bestSafe.metrics.totalDistance) *
            100
          ).toFixed(2),
        )
      : 0;

  const autoDisabledSafeCut = unsafeExtraGainPct >= unsafeMinExtraGainPct;
  const winner = autoDisabledSafeCut ? bestUnsafe : bestSafe;

  // Đo Tệp gốc cùng Tầng tôn thừa nền để tỷ lệ so sánh công bằng
  let originalMetrics;
  if (
    tier2NoBridge &&
    tier2NoBridge.effectiveMode !== REMNANT_MODES.OFF &&
    tier2NoBridge.cutContours?.length > 0
  ) {
    const origBody = validation.classifiedContours
      .filter((c) => c.role !== 'rip_cut')
      .map((c) => ({
        ...c.contour,
        partId: c.id,
        partMinX: c.bounds.minX,
        role: c.role,
      }));
    originalMetrics = measureScheduledProgram(
      program,
      origBody,
      validation.ripCut,
      tier2NoBridge,
      sheetMaxY,
      { safeCutEnabled: false, validation, allowReanchorParts: false },
    );
  } else {
    originalMetrics = computeProgramMetrics(program);
  }

  const vsOriginalPct =
    originalMetrics.totalDistance > 0
      ? Number(
          (
            ((winner.metrics.totalDistance - originalMetrics.totalDistance) /
              originalMetrics.totalDistance) *
            100
          ).toFixed(1),
        )
      : 0;

  const chosenConfig = {
    selectedMode: OPTIMIZE_MODES.OPTIMAL,
    safeCutEnabled: winner.safeCutEnabled,
    holeCutMode: winner.holeCutMode,
    bridgeCutEnabled: winner.bridgeCutEnabled,
    microJointEnabled: autoMicroJointEnabled,
    remnantMode,
  };

  const summary = {
    evaluatedCount: 8,
    bestSafe,
    bestUnsafe,
    unsafeExtraGainPct,
    unsafeMinExtraGainPct,
    autoDisabledSafeCut,
    smallPartCount: smallPartIds.size,
    vsOriginalPct,
  };

  return {
    chosenConfig,
    config: chosenConfig,
    summary,
    bestSafe,
    bestUnsafe,
    unsafeExtraGainPct,
    unsafeMinExtraGainPct,
    autoDisabledSafeCut,
    smallPartCount: smallPartIds.size,
    vsOriginalPct,
    evaluatedCombos: 8,
  };
}

/**
 * So sánh 2 dòng duy nhất: Tệp gốc vs Tối Ưu.
 * - Tính Tầng 1 Tôn thừa 1 lần duy nhất cho cả 2 dòng.
 * - Dòng Tệp gốc ghép Tầng 2 nền (không nối cầu); dòng Tối Ưu dùng chung Tầng 1 và ưu tiên
 *   Cầu nối kiêm chẻ xương (nếu bật Cắt nối cầu) để thay thế nhát xẻ Khung chữ L độc lập.
 */
export function compareCuttingModes(program, options = {}) {
  const originalBaseMetrics = computeProgramMetrics(program);
  const remnantMode = options.remnantMode ?? REMNANT_MODES.OFF;
  const origValidation = validateSheet(program, {
    maxY: options.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
    excludeRipCutFromYCheck: true,
  });

  let sharedTier1 = options.tier1Plan ?? null;
  let origRemnantPlan = options.remnantPlan ?? null;

  if (!origRemnantPlan && !sharedTier1 && remnantMode && remnantMode !== REMNANT_MODES.OFF) {
    sharedTier1 = computeTier1RemnantPlan(
      origValidation,
      buildRemnantOptionsFromPathOptions(options, remnantMode),
    );
  }
  if (!origRemnantPlan && sharedTier1) {
    origRemnantPlan = finalizeTier2RemnantPlan(sharedTier1, origValidation);
  }

  // Xây phương án Tệp gốc (nếu bật Tôn thừa thì chèn cùng logic cuốn chiếu để so sánh công bằng)
  let originalProgramWithRemnant = program;
  let originalFullMetrics = originalBaseMetrics;
  let originalRemnantTravelMetrics = null;

  if (
    origRemnantPlan &&
    origRemnantPlan.effectiveMode !== REMNANT_MODES.OFF &&
    origRemnantPlan.cutContours?.length > 0
  ) {
    const origBody = origValidation.classifiedContours
      .filter((c) => c.role !== 'rip_cut')
      .map((c) => ({
        ...c.contour,
        partId: c.id,
        partMinX: c.bounds.minX,
        role: c.role,
      }));
    const scheduledOrig = scheduleSynchronizedCycle(
      origBody,
      origValidation.ripCut,
      origRemnantPlan,
      options.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
      { safeCutEnabled: false, validation: origValidation, allowReanchorParts: false },
    ).map((c, idx) => ({ ...c, id: idx + 1 }));

    originalProgramWithRemnant = {
      ...program,
      contours: scheduledOrig,
    };
    originalFullMetrics = computeProgramMetrics(originalProgramWithRemnant);
    originalRemnantTravelMetrics = buildRemnantTravelMetrics(
      originalFullMetrics,
      originalBaseMetrics,
      origRemnantPlan,
    );
  }

  // Xây phương án Tối Ưu duy nhất (dùng chung sharedTier1 để kích hoạt Cầu nối kiêm chẻ xương & né tôn thừa)
  const optResult = optimizeCuttingPath(program, {
    ...options,
    precomputedValidation: origValidation,
    tier1Plan: sharedTier1 ?? undefined,
    remnantPlan: sharedTier1 ? undefined : origRemnantPlan,
    mode: OPTIMIZE_MODES.OPTIMAL,
  });

  const refM = originalFullMetrics;
  const optM = optResult.fullMetrics;

  const rapidReductionPercent =
    refM.rapidDistance > 0
      ? Number((((refM.rapidDistance - optM.rapidDistance) / refM.rapidDistance) * 100).toFixed(1))
      : 0;
  const totalReductionPercent =
    refM.totalDistance > 0
      ? Number((((refM.totalDistance - optM.totalDistance) / refM.totalDistance) * 100).toFixed(1))
      : 0;
  const rawTotalDiff =
    refM.totalDistance > 0
      ? Number((((optM.totalDistance - refM.totalDistance) / refM.totalDistance) * 100).toFixed(1))
      : 0;
  const totalDiffPercent = Object.is(rawTotalDiff, -0) ? 0 : rawTotalDiff;

  const modeDef = CNC_GUARDRAILS.CUT_MODES[0];
  const comparisonRows = [
    {
      id: 'original',
      shortLabel: 'Tệp gốc',
      label: 'Giữ nguyên thứ tự cắt gốc của tệp .CNC',
      metrics: refM,
      baseMetrics: originalBaseMetrics,
      rapidReductionPercent: 0,
      totalReductionPercent: 0,
      totalDiffPercent: 0,
      microJointCount: 0,
      bridgeCount: 0,
    },
    {
      id: OPTIMIZE_MODES.OPTIMAL,
      shortLabel: modeDef.shortLabel,
      label: modeDef.label,
      metrics: optM,
      baseMetrics: optResult.baseMetrics,
      rapidReductionPercent,
      totalReductionPercent,
      totalDiffPercent,
      microJointCount: optResult.microJoints.length,
      bridgeCount: optResult.bridges.length,
    },
  ];

  return {
    original: {
      program: originalProgramWithRemnant,
      baseProgram: program,
      metrics: originalFullMetrics,
      baseMetrics: originalBaseMetrics,
      fullMetrics: originalFullMetrics,
      remnantTravelMetrics: originalRemnantTravelMetrics,
      microJoints: [],
      bridges: [],
      remnantPlan: origRemnantPlan,
      activeMicroJointPartIds: [],
    },
    optimized: optResult,
    modes: {
      [OPTIMIZE_MODES.OPTIMAL]: optResult,
    },
    comparisonRows,
    remnantPlan: optResult.remnantPlan ?? origRemnantPlan,
  };
}

/**
 * Xây chuỗi các bước mô phỏng 2D (chạy không tải, cắt, cắt nối cầu).
 */
export function buildSimulationTimeline(programOrContours) {
  const contours = Array.isArray(programOrContours)
    ? programOrContours
    : programOrContours?.contours ?? [];

  const steps = [];
  let cursor = { x: 0, y: 0, z: 0 };
  let accDist = 0;

  for (let cIdx = 0; cIdx < contours.length; cIdx += 1) {
    const contour = contours[cIdx];
    if (!contour?.segments?.length) continue;

    const start = contour.startPoint ?? contour.segments[0].from;
    const rapidLen = dist2D(cursor, start);
    if (rapidLen > EPS) {
      steps.push({
        kind: 'rapid',
        type: 'G00',
        from: { ...cursor },
        to: { ...start },
        length: rapidLen,
        startDist: accDist,
        endDist: accDist + rapidLen,
        contourId: contour.id ?? cIdx + 1,
        role: contour.role ?? 'part',
      });
      accDist += rapidLen;
    }

    for (const seg of contour.segments) {
      const len = computeSegmentLength(seg);
      if (len <= EPS) continue;
      steps.push({
        kind: seg.isBridge ? 'bridge' : 'cut',
        type: seg.type,
        from: { ...seg.from },
        to: { ...seg.to },
        radius: seg.radius,
        length: len,
        startDist: accDist,
        endDist: accDist + len,
        contourId: contour.id ?? cIdx + 1,
        role: contour.role ?? 'part',
      });
      accDist += len;
    }

    const lastSeg = contour.segments[contour.segments.length - 1];
    cursor = { ...(contour.endPoint ?? lastSeg.to) };
  }

  return {
    steps,
    totalLength: accDist,
  };
}

export function sampleStepPoint(step, localDist) {
  const t = step.length > EPS ? Math.max(0, Math.min(1, localDist / step.length)) : 1;

  if (step.type === 'G02' || step.type === 'G03') {
    const arc = computeArcGeometry(step.from, step.to, step.radius, step.type);
    if (arc) {
      const angle = arc.startAngle + arc.sweep * t;
      return {
        x: arc.cx + arc.radius * Math.cos(angle),
        y: arc.cy + arc.radius * Math.sin(angle),
      };
    }
  }

  return {
    x: step.from.x + (step.to.x - step.from.x) * t,
    y: step.from.y + (step.to.y - step.from.y) * t,
  };
}

export function sampleTimelineAtDistance(timeline, distance) {
  if (!timeline || !timeline.steps.length) {
    return {
      point: { x: 0, y: 0 },
      stepIndex: -1,
      currentKind: 'idle',
      progress: 0,
    };
  }

  const clamped = Math.max(0, Math.min(timeline.totalLength, distance));
  const progress = timeline.totalLength > 0 ? clamped / timeline.totalLength : 1;

  if (clamped >= timeline.totalLength - EPS) {
    const last = timeline.steps[timeline.steps.length - 1];
    return {
      point: { x: last.to.x, y: last.to.y },
      stepIndex: timeline.steps.length,
      currentKind: 'done',
      progress: 1,
    };
  }

  for (let i = 0; i < timeline.steps.length; i += 1) {
    const step = timeline.steps[i];
    if (clamped <= step.endDist + EPS) {
      const localDist = Math.max(0, clamped - step.startDist);
      return {
        point: sampleStepPoint(step, localDist),
        stepIndex: i,
        localDist,
        currentKind: step.kind,
        progress,
      };
    }
  }

  const last = timeline.steps[timeline.steps.length - 1];
  return {
    point: { x: last.to.x, y: last.to.y },
    stepIndex: timeline.steps.length,
    currentKind: 'done',
    progress: 1,
  };
}
