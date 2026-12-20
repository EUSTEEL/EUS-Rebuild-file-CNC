import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CNC_GUARDRAILS,
  OPTIMIZE_MODES,
  REMNANT_MODES,
  adjustRipCut,
  autoPilotOptimizeSheet,
  checkContoursIntrudeParts,
  compareCuttingModes,
  computeRemnantPlan,
  generateSeYoungCnc,
  isPointInPolygon,
  measureMinClearanceToParts,
  optimizeCuttingPath,
  parseSeYoungCnc,
  sampleContourPoints,
  validateSheet,
} from '../../src/core/index.js';

const FIXTURES_DIR = resolve(process.cwd(), 'tests/fixtures/cnc');

const ALL_TWENTY_ONE_FILES = [
  '544.CNC',
  '551.CNC',
  '281.CNC',
  '541.CNC',
  '273.CNC',
  '276.CNC',
  '277.CNC',
  '279.CNC',
  '280.CNC',
  '288.CNC',
  '289.CNC',
  '641.CNC',
  '252.CNC',
  '290.CNC',
  '292.CNC',
  '304.CNC',
  '572.CNC',
  '391.CNC',
  '392.CNC',
  '197.CNC',
  '16617.CNC',
];

function loadAdjusted(filename) {
  const raw = readFileSync(resolve(FIXTURES_DIR, filename), 'utf8');
  const parsed = parseSeYoungCnc(raw);
  const { program, ripCutInfo } = adjustRipCut(parsed);
  const validation = validateSheet(program, { maxY: 1200, excludeRipCutFromYCheck: true });
  return { parsed, program, ripCutInfo, validation };
}

function pointToSegDist(px, py, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  if (l2 <= 1e-12) return Math.hypot(px - a.x, py - a.y);
  const t = Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / l2));
  return Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy));
}

function minDistanceSegmentToPolygon(p1, p2, polygon) {
  if (!polygon || polygon.length < 3) return Number.POSITIVE_INFINITY;
  const len = Math.hypot(p2.x - p1.x, p2.y - p1.y);
  const steps = Math.max(8, Math.ceil(len / 2));
  let minD = Number.POSITIVE_INFINITY;

  for (let s = 0; s <= steps; s += 1) {
    const t = s / steps;
    const pt = { x: p1.x + (p2.x - p1.x) * t, y: p1.y + (p2.y - p1.y) * t };
    if (isPointInPolygon(pt, polygon)) return 0;
    for (let i = 0; i < polygon.length; i += 1) {
      const a = polygon[i];
      const b = polygon[(i + 1) % polygon.length];
      const d = pointToSegDist(pt.x, pt.y, a, b);
      if (d < minD) minD = d;
    }
  }
  for (const v of polygon) {
    const d = pointToSegDist(v.x, v.y, p1, p2);
    if (d < minD) minD = d;
  }
  return minD;
}

function horizontalPolygonXIntervals(y, poly) {
  const xs = [];
  for (let i = 0; i < poly.length; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    if ((a.y <= y && b.y > y) || (b.y <= y && a.y > y)) {
      xs.push(a.x + ((y - a.y) / (b.y - a.y)) * (b.x - a.x));
    }
  }
  xs.sort((u, v) => u - v);
  const out = [];
  for (let i = 0; i + 1 < xs.length; i += 2) {
    if (xs[i + 1] - xs[i] > 0.05) out.push([xs[i], xs[i + 1]]);
  }
  return out;
}

function measureMinParallelWallDistanceForVerticalRelief(contour, parts, maxY = 1200) {
  const x = contour.startPoint.x;
  const yStart = contour.startPoint.y;
  const yEnd = Math.max(0, Math.min(maxY, contour.endPoint.y));
  const dir = yEnd >= yStart ? 1 : -1;
  const bodyLen = Math.abs(yEnd - yStart);
  const partPolys = parts.map((p) => ({
    bounds: p.bounds,
    poly: sampleContourPoints(p.contour, 3),
  }));

  let minWall = Number.POSITIVE_INFINITY;
  for (let off = 8; off <= bodyLen; off += 8) {
    const ry = yStart + dir * off;
    for (const pp of partPolys) {
      if (ry < pp.bounds.minY || ry > pp.bounds.maxY) continue;
      for (const [a, b] of horizontalPolygonXIntervals(ry, pp.poly)) {
        if (b <= x + 0.25) {
          minWall = Math.min(minWall, Math.max(0, x - b));
        } else if (a >= x - 0.25) {
          minWall = Math.min(minWall, Math.max(0, a - x));
        } else {
          return 0;
        }
      }
    }
  }
  return minWall;
}

function computePocketSplitRatioAtX(pocket, x) {
  let left = 0;
  for (let i = 0; i < pocket.cells.length; i += 1) {
    const c = pocket.cells[i] % pocket.gridCols;
    const cx = (c + 0.5) * pocket.cellMm;
    if (cx < x) left += 1;
  }
  return pocket.cellCount > 0 ? left / pocket.cellCount : 0;
}

function assertAllPiercesInsideSheet(contours, maxY = 1200) {
  for (const c of contours) {
    if (c.role === 'rip_cut') continue;
    expect(c.startPoint.x).toBeGreaterThanOrEqual(-0.05);
    expect(c.startPoint.y).toBeGreaterThanOrEqual(-0.05);
    expect(c.startPoint.y).toBeLessThanOrEqual(maxY + 0.05);
  }
}

function assertNonDecreasingPartMinX(contours) {
  const parts = contours.filter((c) => c.role === 'part');
  for (let i = 1; i < parts.length; i += 1) {
    expect(parts[i].partMinX).toBeGreaterThanOrEqual(parts[i - 1].partMinX - 0.15);
  }
}

function assertNoBridgeHitsRemnants(bridges, remnantPlan, minClearMm = 1.0) {
  const keepPolys = (remnantPlan?.polygons || []).filter(
    (p) => p.kind !== 'in_hole' && Array.isArray(p.points) && p.points.length >= 3,
  );
  for (const br of bridges || []) {
    for (const kp of keepPolys) {
      const d = minDistanceSegmentToPolygon(br.from, br.to, kp.points);
      expect(d).toBeGreaterThanOrEqual(minClearMm - 0.05);
    }
  }
}

describe('Lát 3C-5 — Bộ test TDD & Golden Test toàn cục (4 tệp mới + 17 tệp cũ = 21 tệp)', () => {
  it('T1 (544.CNC + 7 tệp nặng cũ) — Sửa chọn vị trí nhát xẻ mảng đặc nặng >= 0.15 m²: chia cân bằng 35%-65%, khóa vách phôi song song >= 20 mm, nhảy vào giữa lòng mảng X ≈ 4470 cách 2 bên ~90-110 mm', () => {
    expect(CNC_GUARDRAILS.REMNANT_DEFAULTS.RELIEF_PARALLEL_WALL_MIN_CLEARANCE_MM).toBe(20);
    expect(CNC_GUARDRAILS.REMNANT_DEFAULTS.RELIEF_AREA_BALANCE_MIN_RATIO).toBe(0.35);
    expect(CNC_GUARDRAILS.REMNANT_DEFAULTS.RELIEF_AREA_BALANCE_MAX_RATIO).toBe(0.65);

    const { validation: v544 } = loadAdjusted('544.CNC');
    const rem544 = computeRemnantPlan(v544, {
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });
    expect(rem544.heavyPockets).toHaveLength(1);
    expect(rem544.reliefContours).toHaveLength(1);

    const rc = rem544.reliefContours[0];
    expect(rc.reliefKind).toBe('heavy_pocket_top');
    expect(rc.preserveDirection).toBe(true);
    expect(rc.startPoint.x).toBeGreaterThanOrEqual(4445);
    expect(rc.startPoint.x).toBeLessThanOrEqual(4495);
    expect(rc.startPoint.y).toBeCloseTo(750.4, 0);
    expect(rc.endPoint.y).toBeCloseTo(1204.0, 1);

    // Cách vách Part #5 (X_max=4368) và Part #6 (X_min=4572) khoảng ~90-110 mm
    const dLeft = rc.startPoint.x - 4368;
    const dRight = 4572 - rc.startPoint.x;
    expect(Math.min(dLeft, dRight)).toBeGreaterThanOrEqual(85);
    expect(measureMinParallelWallDistanceForVerticalRelief(rc, v544.parts, 1200)).toBeGreaterThanOrEqual(20);

    // Chia cân bằng diện tích 2 nửa 35%-65%
    const ratio = computePocketSplitRatioAtX(rem544.heavyPockets[0], rc.startPoint.x);
    expect(ratio).toBeGreaterThanOrEqual(0.35);
    expect(ratio).toBeLessThanOrEqual(0.65);

    // 7 tệp có heavyPockets cũ vẫn giữ đủ nhát & toàn thân cách vách song song >= 20 mm
    const oldHeavyFiles = [
      ['197.CNC', 1],
      ['273.CNC', 1],
      ['276.CNC', 2],
      ['279.CNC', 2],
      ['288.CNC', 2],
      ['304.CNC', 6],
      ['391.CNC', 1],
    ];
    for (const [fname, expectedCount] of oldHeavyFiles) {
      const { validation } = loadAdjusted(fname);
      const rem = computeRemnantPlan(validation, {
        remnantMode: REMNANT_MODES.SMART,
        maxY: 1200,
      });
      const heavyReliefs = rem.reliefContours.filter((c) => c.reliefKind !== 'top_narrow_strip');
      expect(heavyReliefs, `${fname} phải giữ đủ nhát xẻ mảng đặc nặng`).toHaveLength(expectedCount);
      for (const c of heavyReliefs) {
        if (Math.abs(c.startPoint.x - c.endPoint.x) <= 0.25) {
          const minWall = measureMinParallelWallDistanceForVerticalRelief(c, validation.parts, 1200);
          expect(minWall, `${fname} nhát tại X=${c.startPoint.x} phải cách vách >= 20 mm`).toBeGreaterThanOrEqual(19.9);
        }
      }
    }
  });

  it('T2 (551.CNC) — Bám biên bậc thang vuông góc sạch (CONTOUR_EXTEND & SMART): ăn bậc lên trên #1/#2 và gộp #5, khe >= 4.1 mm, tăng diện tích >= +0.15 m², không tăng điểm bắt đầu, chia đoạn khóa preserveDirection', () => {
    const { validation, program } = loadAdjusted('551.CNC');
    const rectOnly = computeRemnantPlan(validation, {
      remnantMode: REMNANT_MODES.RECT_ONLY,
      maxY: 1200,
    });

    for (const mode of [REMNANT_MODES.CONTOUR_EXTEND, REMNANT_MODES.SMART]) {
      const plan = computeRemnantPlan(validation, { remnantMode: mode, maxY: 1200 });
      const stepped = plan.extendedPolygons.find((e) => e.extendedKind === 'stepped');
      expect(stepped, `551.CNC (${mode}) phải có đa giác bậc thang sạch`).toBeDefined();
      expect(stepped.areaM2).toBeGreaterThanOrEqual(0.82);
      expect(stepped.minClearanceMm).toBeGreaterThanOrEqual(4.1);
      expect(stepped.points.length).toBeGreaterThanOrEqual(6);
      expect(stepped.labelAnchor).toBeDefined();
      expect(isPointInPolygon(stepped.labelAnchor, stepped.points)).toBe(true);

      // Tổng diện tích tôn thừa tăng mạnh >= +0.15 m² so với RECT_ONLY
      expect(plan.totalRemnantAreaM2).toBeGreaterThanOrEqual(rectOnly.totalRemnantAreaM2 + 0.15);
      expect(plan.minRemnantClearanceMm).toBeGreaterThanOrEqual(4.1);
      expect(checkContoursIntrudeParts(plan.cutContours, validation.parts)).toHaveLength(0);

      // Không tăng số điểm bắt đầu tôn thừa so với Chỉ khoanh chữ nhật
      expect(plan.remnantContours.length).toBeLessThanOrEqual(rectOnly.remnantContours.length);

      // Mọi đường chia đoạn <= 3000 mm phải khóa preserveDirection = true, đi từ cạnh bậc lên 1204 (không đục mồi Y > 1200)
      const splitContours = plan.remnantContours.filter((c) => c.role === 'remnant_split');
      expect(splitContours.length).toBeGreaterThanOrEqual(1);
      for (const sc of splitContours) {
        expect(sc.preserveDirection).toBe(true);
        expect(sc.startPoint.y).toBeLessThanOrEqual(1200);
        expect(sc.endPoint.y).toBeCloseTo(1204, 1);
      }
      assertAllPiercesInsideSheet(plan.cutContours, 1200);
    }

    // Không ghi đè khi người dùng kéo thả chỉnh tay customRects
    const custom = computeRemnantPlan(validation, {
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
      customRects: [{ id: 'rect-1', x1: 0, y1: 1050, x2: 3500, y2: 1200 }],
    });
    expect(custom.extendedPolygons).toHaveLength(0);
    expect(custom.rects).toHaveLength(1);

    // Chạy optimizeCuttingPath đảm bảo 0 va chạm và 0 đục mồi ngoài khổ
    const opt = optimizeCuttingPath(program, {
      mode: OPTIMIZE_MODES.OPTIMAL,
      safeCutEnabled: true,
      bridgeCutEnabled: true,
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });
    assertAllPiercesInsideSheet(opt.program.contours, 1200);
    assertNoBridgeHitsRemnants(opt.bridges, opt.remnantPlan, 1.0);
  });

  it('T3 (281.CNC & 277.CNC) — Bám biên bậc thang sạch làm phẳng vết khía < 25 mm & hốc < 400 mm (281: 2 mức phẳng 1.03 m²; 277: ăn gọn hốc +0.144 m²)', () => {
    const { validation: v281, program: p281 } = loadAdjusted('281.CNC');
    const rect281 = computeRemnantPlan(v281, { remnantMode: REMNANT_MODES.RECT_ONLY, maxY: 1200 });

    for (const mode of [REMNANT_MODES.CONTOUR_EXTEND, REMNANT_MODES.SMART]) {
      const plan = computeRemnantPlan(v281, { remnantMode: mode, maxY: 1200 });
      expect(plan.rects).toHaveLength(0);
      expect(plan.extendedPolygons).toHaveLength(1);
      const stepped = plan.extendedPolygons[0];
      expect(stepped.extendedKind).toBe('stepped');
      expect(stepped.areaM2).toBeGreaterThanOrEqual(1.02);
      expect(stepped.minClearanceMm).toBeGreaterThanOrEqual(4.1);
      // 2 mức phẳng [0..~3699] Y≈999.5 và [~3699..5926] Y≈1070.1 => đa giác đúng 6 đỉnh (không răng cưa!)
      expect(stepped.points).toHaveLength(6);
      expect(stepped.labelAnchor).toBeDefined();
      expect(isPointInPolygon(stepped.labelAnchor, stepped.points)).toBe(true);

      // Không tăng số điểm bắt đầu so với RECT_ONLY
      expect(plan.remnantContours.length).toBeLessThanOrEqual(rect281.remnantContours.length);

      // Đường chia tại X ≈ 2963 đi từ cạnh bậc Y ≈ 999.5 lên 1204, khóa preserveDirection = true
      const splits = plan.remnantContours.filter((c) => c.role === 'remnant_split');
      expect(splits).toHaveLength(1);
      expect(splits[0].preserveDirection).toBe(true);
      expect(splits[0].startPoint.y).toBeLessThan(1005);
      expect(splits[0].endPoint.y).toBeCloseTo(1204, 1);
      assertAllPiercesInsideSheet(plan.cutContours, 1200);
    }

    const opt281 = optimizeCuttingPath(p281, {
      safeCutEnabled: true,
      bridgeCutEnabled: true,
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });
    assertAllPiercesInsideSheet(opt281.program.contours, 1200);
    assertNoBridgeHitsRemnants(opt281.bridges, opt281.remnantPlan, 1.0);

    // 277.CNC: ăn gọn hốc vuông góc [770..1210]x[670..998.6] (+0.144 m², tổng >= 1.49 m², 0 xẻ khung, +0 mồi)
    const { validation: v277 } = loadAdjusted('277.CNC');
    const rem277 = computeRemnantPlan(v277, { remnantMode: REMNANT_MODES.SMART, maxY: 1200 });
    expect(rem277.totalRemnantAreaM2).toBeGreaterThanOrEqual(1.48);
    expect(rem277.extendedPolygons.some((e) => e.extendedKind === 'stepped')).toBe(true);
    expect(rem277.reliefContours).toHaveLength(0);
    expect(rem277.minRemnantClearanceMm).toBeGreaterThanOrEqual(4.0);
  });

  it('T4 (641, 252, 280, 288.CNC) — Giữ nguyên 100% các hình thang vát chéo và đường chéo sạch, không bị bậc thang ghi đè', () => {
    const { validation: v641 } = loadAdjusted('641.CNC');
    const rem641 = computeRemnantPlan(v641, { remnantMode: REMNANT_MODES.SMART, maxY: 1200 });
    expect(rem641.extendedPolygons).toHaveLength(2);
    expect(rem641.extendedPolygons.every((e) => e.extendedKind !== 'stepped')).toBe(true);
    expect(rem641.totalRemnantAreaM2).toBeCloseTo(1.344, 2);

    const { validation: v252 } = loadAdjusted('252.CNC');
    const rem252 = computeRemnantPlan(v252, { remnantMode: REMNANT_MODES.SMART, maxY: 1200 });
    expect(rem252.diagonalRemnants).toHaveLength(1);
    expect(rem252.diagonalRemnants[0].areaM2).toBeCloseTo(0.719, 2);

    const { validation: v280 } = loadAdjusted('280.CNC');
    const rem280 = computeRemnantPlan(v280, { remnantMode: REMNANT_MODES.SMART, maxY: 1200 });
    expect(rem280.extendedPolygons).toHaveLength(2);
    expect(rem280.extendedPolygons.every((e) => e.extendedKind !== 'stepped')).toBe(true);
    const bot280 = rem280.extendedPolygons.find((e) => e.bounds.x1 >= 4300 && e.bounds.y1 <= 10);
    expect(bot280.bounds.y1).toBeCloseTo(4.0, 1);

    const { validation: v288 } = loadAdjusted('288.CNC');
    const rem288 = computeRemnantPlan(v288, { remnantMode: REMNANT_MODES.SMART, maxY: 1200 });
    expect(rem288.extendedPolygons).toHaveLength(1);
    expect(rem288.extendedPolygons[0].extendedKind).not.toBe('stepped');
    expect(rem288.rects).toHaveLength(2);
    expect(rem288.totalRemnantAreaM2).toBeCloseTo(0.984, 2);
  });

  it('T5 (541.CNC Phương án 541-A + kịch bản 50-99 mm + bẫy khe 4 mm + đa số cột >= 70%) — Sửa lỗi localUsed 541.CNC & Xẻ dải phế liệu đặc dài biên Trên R=25 mm, chia <= 1800 mm trên lưng phẳng phôi né khe >= 30 mm', () => {
    const { validation: v541, program: p541 } = loadAdjusted('541.CNC');

    // (a) Phương án 541-A ở ngưỡng mặc định 100x500 mm: sửa lỗi localUsed -> thu hồi 0.486 m² (4195.8 x 115.9 mm)
    const rem541Default = computeRemnantPlan(v541, {
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
      minShortMm: 100,
    });
    expect(rem541Default.rects).toHaveLength(1);
    expect(rem541Default.rects[0].height).toBeGreaterThanOrEqual(115);
    expect(rem541Default.rects[0].width).toBeGreaterThanOrEqual(4190);
    expect(rem541Default.totalRemnantAreaM2).toBeGreaterThanOrEqual(0.48);
    expect(rem541Default.minRemnantClearanceMm).toBeGreaterThanOrEqual(4.0);
    expect(rem541Default.reliefContours).toHaveLength(0);

    // (b) 541.CNC với minShortMm = 120 (dải 115.9 mm không đủ ngưỡng tôn thừa) -> bộ quét dải đặc biên Trên Tầng 2
    //     sinh đúng 2 nhát đứng ngắn (~123.6 mm) quanh X ≈ 1735 và X ≈ 3475 trên lưng phẳng phôi, né khe 4 mm >= 30 mm
    const rem541Strip = computeRemnantPlan(v541, {
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
      minShortMm: 120,
    });
    expect(rem541Strip.rects).toHaveLength(0);
    const stripCuts541 = rem541Strip.reliefContours.filter((c) => c.reliefKind === 'top_narrow_strip');
    expect(stripCuts541).toHaveLength(2);
    stripCuts541.sort((a, b) => a.startPoint.x - b.startPoint.x);

    expect(stripCuts541[0].startPoint.x).toBeGreaterThanOrEqual(1550);
    expect(stripCuts541[0].startPoint.x).toBeLessThanOrEqual(1950);
    expect(stripCuts541[1].startPoint.x).toBeGreaterThanOrEqual(3250);
    expect(stripCuts541[1].startPoint.x).toBeLessThanOrEqual(3700);

    // Các khe dọc giữa 2 phôi trên 541.CNC nằm tại X = 1044, 2086, 3128, 4170, 5212
    const gapXs541 = [1044, 2086, 3128, 4170, 5212];
    for (const c of stripCuts541) {
      expect(c.preserveDirection).toBe(true);
      expect(c.startPoint.y).toBeCloseTo(1080.4, 1);
      expect(c.endPoint.y).toBeCloseTo(1204.0, 1);
      for (const gx of gapXs541) {
        expect(Math.abs(c.startPoint.x - gx)).toBeGreaterThanOrEqual(30);
      }
    }
    expect(checkContoursIntrudeParts(rem541Strip.cutContours, v541.parts)).toHaveLength(0);
    assertAllPiercesInsideSheet(rem541Strip.cutContours, 1200);

    // (c) Kịch bản tổng hợp 50-99 mm (Y_part = 1110.0, bề rộng đặc 90 mm, dài 5200 mm, minShortMm = 100)
    //     Cố tình đặt khe 4 mm giữa phôi #2 và #3 ngay đúng mục tiêu X = 1733 và đặt 1 đoạn hụt ngắn 200 mm
    //     (Y = 1160 -> rộng 40 mm) giữa phôi #4 để kiểm chứng quy tắc đa số cột >= 70% + né khe >= 30 mm!
    const buildRectPart = (id, x1, x2, y2, notchAtX = null) => {
      const segs = [];
      if (notchAtX !== null) {
        // Phôi có u lồi ngắn 180 mm cao lên Y = 1160 (dải còn 40 mm < 50 mm cục bộ)
        segs.push(
          `G00 X${x1.toFixed(1)} Y4.0 Z0.0`,
          'T01',
          `G01 X${x2.toFixed(1)} Y4.0 Z0.0`,
          `G01 X${x2.toFixed(1)} Y${y2.toFixed(1)} Z0.0`,
          `G01 X${(notchAtX + 90).toFixed(1)} Y${y2.toFixed(1)} Z0.0`,
          `G01 X${(notchAtX + 90).toFixed(1)} Y1160.0 Z0.0`,
          `G01 X${(notchAtX - 90).toFixed(1)} Y1160.0 Z0.0`,
          `G01 X${(notchAtX - 90).toFixed(1)} Y${y2.toFixed(1)} Z0.0`,
          `G01 X${x1.toFixed(1)} Y${y2.toFixed(1)} Z0.0`,
          `G01 X${x1.toFixed(1)} Y4.0 Z0.0`,
          'T02',
        );
      } else {
        segs.push(
          `G00 X${x1.toFixed(1)} Y4.0 Z0.0`,
          'T01',
          `G01 X${x2.toFixed(1)} Y4.0 Z0.0`,
          `G01 X${x2.toFixed(1)} Y${y2.toFixed(1)} Z0.0`,
          `G01 X${x1.toFixed(1)} Y${y2.toFixed(1)} Z0.0`,
          `G01 X${x1.toFixed(1)} Y4.0 Z0.0`,
          'T02',
        );
      }
      return segs;
    };

    // 5 phôi dài tổng 5200 mm, khe 4 mm tại X = 865, 1733 (đúng tâm chia 1!), 2600, 3467 (đúng tâm chia 2!), 4334
    const rawLines = [
      ...buildRectPart(1, 4, 863, 1110),
      ...buildRectPart(2, 867, 1731, 1110),
      ...buildRectPart(3, 1735, 2598, 1110),
      ...buildRectPart(4, 2602, 3465, 1110, 3030), // đoạn hụt cục bộ 180 mm (rộng 40 mm) nhưng > 70% vẫn đạt 90 mm!
      ...buildRectPart(5, 3469, 4332, 1110),
      ...buildRectPart(6, 4336, 5200, 1110),
      'G00 X5204.0 Y0.0 Z0.0',
      'T01',
      'G01 X5204.0 Y1204.0 Z0.0',
      'T02',
      'M03',
    ].map((line, idx) => `N${String(idx).padStart(2, '0')} ${line}`);

    const synthParsed = parseSeYoungCnc(`${rawLines.join('\r\n')}\r\n`);
    const synthVal = validateSheet(synthParsed, { maxY: 1200, excludeRipCutFromYCheck: true });
    const synthRem = computeRemnantPlan(synthVal, {
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
      minShortMm: 100,
    });
    expect(synthRem.rects).toHaveLength(0);
    const synthStrips = synthRem.reliefContours.filter((c) => c.reliefKind === 'top_narrow_strip');
    expect(synthStrips).toHaveLength(2);
    synthStrips.sort((a, b) => a.startPoint.x - b.startPoint.x);

    const synthGaps = [865, 1733, 2600, 3467, 4334];
    for (const c of synthStrips) {
      const len = c.endPoint.y - c.startPoint.y;
      expect(len).toBeCloseTo(93.6, 1); // 1204.0 - 1110.4 = 93.6 mm (~94 mm)
      expect(c.startPoint.y).toBeCloseTo(1110.4, 1);
      expect(c.endPoint.y).toBeCloseTo(1204.0, 1);
      expect(c.preserveDirection).toBe(true);
      // Bắt buộc né xa các bẫy khe 4 mm tại X = 1733 & 3467 >= 30 mm!
      for (const gx of synthGaps) {
        expect(Math.abs(c.startPoint.x - gx)).toBeGreaterThanOrEqual(30);
      }
    }

    // Chế độ CONTOUR_EXTEND không được xẻ dải phế liệu (chỉ SMART)
    const synthExtOnly = computeRemnantPlan(synthVal, {
      remnantMode: REMNANT_MODES.CONTOUR_EXTEND,
      maxY: 1200,
      minShortMm: 100,
    });
    expect(synthExtOnly.reliefContours).toHaveLength(0);

    // Chạy optimizeCuttingPath trên 541.CNC với minShortMm=120: ghép cuốn chiếu an toàn
    const opt541Strip = optimizeCuttingPath(p541, {
      safeCutEnabled: true,
      bridgeCutEnabled: true,
      remnantMode: REMNANT_MODES.SMART,
      remnantMinShortMm: 120,
      maxY: 1200,
    });
    assertAllPiercesInsideSheet(opt541Strip.program.contours, 1200);
    assertNonDecreasingPartMinX(opt541Strip.program.contours);
    expect(opt541Strip.remnantPlan.reliefContours.filter((c) => c.reliefKind === 'top_narrow_strip')).toHaveLength(2);
  });

  it('T6 (Toàn cục 21 tệp mẫu thật) — Hiệu năng Auto-Pilot + 0 va chạm phôi/tôn thừa + 0 đục mồi ngoài khổ + chuẩn SeYoung', () => {
    const t0 = performance.now();
    for (const filename of ALL_TWENTY_ONE_FILES) {
      const { program, validation } = loadAdjusted(filename);
      const ap = autoPilotOptimizeSheet(program, {
        unsafeMinExtraGainPct: 3,
        remnantMode: REMNANT_MODES.SMART,
        maxY: 1200,
      });
      const cmp = compareCuttingModes(program, {
        safeCutEnabled: ap.config.safeCutEnabled,
        holeCutMode: ap.config.holeCutMode,
        bridgeCutEnabled: ap.config.bridgeCutEnabled,
        microJointEnabled: ap.config.microJointEnabled,
        remnantMode: REMNANT_MODES.SMART,
        maxY: 1200,
      });
      const opt = cmp.optimized;
      assertNoBridgeHitsRemnants(opt.bridges, opt.remnantPlan, 1.0);
      assertAllPiercesInsideSheet(opt.program.contours, 1200);
      if (ap.config.safeCutEnabled) {
        assertNonDecreasingPartMinX(opt.program.contours);
      }
      expect(checkContoursIntrudeParts(opt.remnantPlan.cutContours, validation.parts)).toHaveLength(0);
      expect(measureMinClearanceToParts(opt.remnantPlan.remnantContours, validation.parts)).toBeGreaterThanOrEqual(4);
      const cnc = generateSeYoungCnc(opt.program);
      expect(cnc.includes('-0.0')).toBe(false);
      expect(cnc.includes('G00 X0.0 Y0.0 Z0.0')).toBe(false);
    }
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(20000);
  }, 35000);
});
