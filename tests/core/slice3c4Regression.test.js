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
  isBridgeSegmentSafe,
  isPointInPolygon,
  measureMinClearanceToParts,
  optimizeCuttingPath,
  parseSeYoungCnc,
  validateSheet,
} from '../../src/core/index.js';

const FIXTURES_DIR = resolve(process.cwd(), 'tests/fixtures/cnc');

const NEW_SEVEN_FILES = [
  '273.CNC',
  '276.CNC',
  '277.CNC',
  '279.CNC',
  '280.CNC',
  '288.CNC',
  '289.CNC',
];

const ALL_SEVENTEEN_FILES = [
  ...NEW_SEVEN_FILES,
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

describe('Lát 3C-4 — Bộ test tái hiện lỗi & kiểm chứng toàn cục (7 tệp mới + 10 tệp cũ)', () => {
  it('Test 1 (273.CNC) — Khóa thứ tự Tầng 1 trước cầu nối & Cấm tuyệt đối mọi cầu nối cắt đè hoặc chạm < 1 mm vào đa giác tôn thừa', () => {
    const { program, validation } = loadAdjusted('273.CNC');
    const rem = computeRemnantPlan(validation, {
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });
    const keepPolys = rem.polygons.filter((p) => p.kind !== 'in_hole');
    expect(keepPolys.length).toBeGreaterThanOrEqual(2);

    // Đoạn cầu #9 -> #11 (4734.0, 921.6) -> (4800.4, 933.3) đâm thẳng vào góc trên-trái rect-1 [4758.1..5368.8 x 770.1..929.2]
    expect(
      isBridgeSegmentSafe(
        { x: 4734.0, y: 921.6 },
        { x: 4800.4, y: 933.3 },
        9,
        11,
        validation,
        100,
        keepPolys,
      ),
    ).toBe(false);

    // Chạy optimizeCuttingPath khi nới tầm cầu nối tới 100 mm cùng chế độ tôn thừa SMART:
    // KHÔNG được sinh cầu nối nào đè hoặc chạm < 1 mm vào bất kỳ mảng tôn thừa nào
    const opt = optimizeCuttingPath(program, {
      mode: OPTIMIZE_MODES.OPTIMAL,
      safeCutEnabled: true,
      bridgeCutEnabled: true,
      bridgeMaxDistanceMm: 100,
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });
    assertNoBridgeHitsRemnants(opt.bridges, opt.remnantPlan, 1.0);
    assertAllPiercesInsideSheet(opt.program.contours, 1200);
    assertNonDecreasingPartMinX(opt.program.contours);
  });

  it('Test 2 (273.CNC) — autoPilotOptimizeSheet chấm điểm 8 tổ hợp SAU KHI ghép tôn thừa cuốn chiếu + trọng số mồi (100–150 mm/mồi) tự bật Cắt nối cầu đạt giảm tối đa', () => {
    const { program } = loadAdjusted('273.CNC');
    const ap = autoPilotOptimizeSheet(program, {
      unsafeMinExtraGainPct: 3,
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });

    expect(ap.config.safeCutEnabled).toBe(true);
    expect(ap.config.bridgeCutEnabled).toBe(true);
    expect(ap.summary.bestSafe.bridgeCount).toBeGreaterThanOrEqual(5);

    const optWithBridge = optimizeCuttingPath(program, {
      safeCutEnabled: ap.config.safeCutEnabled,
      holeCutMode: ap.config.holeCutMode,
      bridgeCutEnabled: true,
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });
    const optNoBridge = optimizeCuttingPath(program, {
      safeCutEnabled: ap.config.safeCutEnabled,
      holeCutMode: ap.config.holeCutMode,
      bridgeCutEnabled: false,
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });

    expect(optWithBridge.fullMetrics.totalDistance).toBeLessThan(
      optNoBridge.fullMetrics.totalDistance - 500,
    );
    expect(optWithBridge.fullMetrics.pierceCount).toBeLessThan(
      optNoBridge.fullMetrics.pierceCount - 3,
    );
  });

  it('Test 3 — Xóa hẳn cơ chế chia đều biên Trên top_frame_split & nâng ngưỡng mảng đặc nặng lên >= 0.15 m² (bỏ sạch mẩu đáy nhỏ 288.CNC, 279.CNC)', () => {
    expect(CNC_GUARDRAILS.REMNANT_DEFAULTS.HEAVY_POCKET_MIN_AREA_MM2).toBe(150000);
    expect(CNC_GUARDRAILS.REMNANT_DEFAULTS.TOP_FRAME_PITCH_DEFAULT_MM).toBeUndefined();

    for (const filename of ALL_SEVENTEEN_FILES) {
      const { validation } = loadAdjusted(filename);
      const plan = computeRemnantPlan(validation, {
        remnantMode: REMNANT_MODES.SMART,
        maxY: 1200,
      });
      const topSplits = plan.reliefContours.filter((c) => c.reliefKind === 'top_frame_split');
      expect(topSplits, `${filename} không được còn top_frame_split`).toHaveLength(0);
    }

    // 288.CNC: bỏ sạch mẩu đáy nhỏ X ≈ 2720 (0.101 m² < 0.15 m²)
    const { validation: v288 } = loadAdjusted('288.CNC');
    const rem288 = computeRemnantPlan(v288, { remnantMode: REMNANT_MODES.SMART, maxY: 1200 });
    const tinyBottom288 = rem288.reliefContours.filter(
      (c) => c.reliefKind === 'heavy_pocket_bottom' && c.startPoint.x > 2200,
    );
    expect(tinyBottom288).toHaveLength(0);

    // 279.CNC: bỏ sạch mẩu đáy nhỏ X ≈ 930 (0.143 m² < 0.15 m²)
    const { validation: v279 } = loadAdjusted('279.CNC');
    const rem279 = computeRemnantPlan(v279, { remnantMode: REMNANT_MODES.SMART, maxY: 1200 });
    const tinyBottom279 = rem279.reliefContours.filter(
      (c) => c.reliefKind === 'heavy_pocket_bottom' && c.startPoint.x < 1400,
    );
    expect(tinyBottom279).toHaveLength(0);
  }, 20000);

  it('Test 4 (279.CNC, 288.CNC) — Cầu nối kiêm chẻ xương (<= 300 mm): ưu tiên chẻ đôi mảng đặc nặng >= 0.15 m², 0 va chạm phôi & tôn thừa, khóa Gap giữ phôi & Cắt An Toàn', () => {
    expect(CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.SKELETON_BRIDGE_MAX_DISTANCE_MM).toBe(300);

    // 279.CNC: túi đáy 0.176 m² được chẻ bằng Cầu nối kiêm chẻ xương (#4 -> #6, ~128 mm) -> 0 nhát xẻ đáy độc lập
    const { program: p279, validation: v279 } = loadAdjusted('279.CNC');
    const opt279 = optimizeCuttingPath(p279, {
      safeCutEnabled: true,
      bridgeCutEnabled: true,
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });
    const skel279 = opt279.bridges.filter((b) => b.bridgeKind === 'skeleton_split');
    expect(skel279.length).toBeGreaterThanOrEqual(1);
    expect(opt279.remnantPlan.reliefContours.filter((c) => c.reliefKind === 'heavy_pocket_bottom')).toHaveLength(0);
    // Túi góc trên-trái 0.164 m² không nối cầu qua được -> vẫn còn đúng 1 nhát xẻ Khung chữ L phía Trên
    expect(opt279.remnantPlan.reliefContours).toHaveLength(1);
    assertNoBridgeHitsRemnants(opt279.bridges, opt279.remnantPlan, 1.0);
    assertNonDecreasingPartMinX(opt279.program.contours);
    assertAllPiercesInsideSheet(opt279.program.contours, 1200);
    expect(checkContoursIntrudeParts(opt279.remnantPlan.cutContours, v279.parts)).toHaveLength(0);

    // 288.CNC: 2 túi nặng 0.185 m² & 0.183 m² đều được chẻ bằng Cầu nối kiêm chẻ xương -> 0 nhát xẻ độc lập!
    const { program: p288, validation: v288 } = loadAdjusted('288.CNC');
    const opt288 = optimizeCuttingPath(p288, {
      safeCutEnabled: true,
      bridgeCutEnabled: true,
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });
    const skel288 = opt288.bridges.filter((b) => b.bridgeKind === 'skeleton_split');
    expect(skel288).toHaveLength(2);
    expect(opt288.remnantPlan.reliefContours).toHaveLength(0);
    assertNoBridgeHitsRemnants(opt288.bridges, opt288.remnantPlan, 1.0);
    assertNonDecreasingPartMinX(opt288.program.contours);
    assertAllPiercesInsideSheet(opt288.program.contours, 1200);
    expect(checkContoursIntrudeParts(opt288.remnantPlan.cutContours, v288.parts)).toHaveLength(0);

    // Khóa bổ sung #1: đồng nhất quy tắc Gap — khi bật Gap thủ công cho phôi #6 trên 279.CNC,
    // tuyệt đối KHÔNG được tạo cầu nối (thường hay kiêm chẻ xương) gắn vào phôi #6
    const opt279Gap6 = optimizeCuttingPath(p279, {
      safeCutEnabled: true,
      bridgeCutEnabled: true,
      microJointEnabled: false,
      microJointOverrides: { 6: true },
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });
    const bridgeTouching6 = opt279Gap6.bridges.filter(
      (b) => b.fromPartId === 6 || b.toPartId === 6,
    );
    expect(bridgeTouching6).toHaveLength(0);
    expect(opt279Gap6.microJoints.some((m) => m.partId === 6)).toBe(true);

    // Khi bật Gap cho phôi #4 (đầu nguồn duy nhất phía trái túi 0.176 m²),
    // tuyệt đối 0 cầu chạm #4 và Tầng 2 tự fallback về đủ 2 nhát xẻ Khung chữ L an toàn (1 đáy + 1 trên)
    const opt279Gap4 = optimizeCuttingPath(p279, {
      safeCutEnabled: true,
      bridgeCutEnabled: true,
      microJointEnabled: false,
      microJointOverrides: { 4: true },
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });
    const bridgeTouching4 = opt279Gap4.bridges.filter(
      (b) => b.fromPartId === 4 || b.toPartId === 4,
    );
    expect(bridgeTouching4).toHaveLength(0);
    expect(opt279Gap4.microJoints.some((m) => m.partId === 4)).toBe(true);
    expect(opt279Gap4.remnantPlan.reliefContours).toHaveLength(2);
  });

  it('Test 5 (276.CNC, 277.CNC + kịch bản tổng hợp) — Khóa chống xẻ chui khe hẹp 3 lớp: cấm đục mồi khe < 30 mm (276) & diệt triệt để nhát ngang 2.84 m chui khe 4 mm (277)', () => {
    // 276.CNC: 0 nhát xẻ đáy (chặn sạch 2 nhát đục mồi trong khe 4 mm tại X=2070, 3790)
    const { program: p276, validation: v276 } = loadAdjusted('276.CNC');
    const rem276 = computeRemnantPlan(v276, { remnantMode: REMNANT_MODES.SMART, maxY: 1200 });
    expect(rem276.reliefContours.filter((c) => c.reliefKind === 'heavy_pocket_bottom')).toHaveLength(0);
    expect(rem276.reliefIntrusionCount).toBe(0);
    assertAllPiercesInsideSheet(rem276.cutContours, 1200);

    const opt276 = optimizeCuttingPath(p276, {
      safeCutEnabled: true,
      bridgeCutEnabled: true,
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });
    assertNoBridgeHitsRemnants(opt276.bridges, opt276.remnantPlan, 1.0);
    assertNonDecreasingPartMinX(opt276.program.contours);
    assertAllPiercesInsideSheet(opt276.program.contours, 1200);

    // 277.CNC: diệt triệt để nhát ngang dài ~2.84 m chui khe 4 mm -> 0 nhát xẻ Khung chữ L!
    const { program: p277, validation: v277 } = loadAdjusted('277.CNC');
    const rem277 = computeRemnantPlan(v277, { remnantMode: REMNANT_MODES.SMART, maxY: 1200 });
    expect(rem277.reliefContours).toHaveLength(0);
    expect(rem277.reliefIntrusionCount).toBe(0);

    const opt277 = optimizeCuttingPath(p277, {
      safeCutEnabled: true,
      bridgeCutEnabled: true,
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });
    assertNoBridgeHitsRemnants(opt277.bridges, opt277.remnantPlan, 1.0);
    assertAllPiercesInsideSheet(opt277.program.contours, 1200);

    // Kịch bản tổng hợp Lớp 2: 2 phôi hình chữ L tạo túi đáy >= 0.20 m² có miệng trên kẹp khe 12 mm (< 30 mm)
    // tại tâm X = 500 -> điểm bắt đầu p1 bị cấm đục mồi trong khe 12 mm (phải tránh ra vùng thoáng >= 30 mm)
    const synthLines = [
      'N00 G90',
      'N01 G00 X0.0 Y0.0',
      // Phôi 1 (trái): bao X=[4..494] phía trên Y=[350..1190], thụt vào X=[4..220] phía dưới Y=[4..350]
      'N02 G00 X4.0 Y4.0',
      'N03 T01',
      'N04 G01 X220.0 Y4.0',
      'N05 G01 X220.0 Y350.0',
      'N06 G01 X494.0 Y350.0',
      'N07 G01 X494.0 Y1190.0',
      'N08 G01 X4.0 Y1190.0',
      'N09 G01 X4.0 Y4.0',
      'N10 T02',
      // Phôi 2 (phải): bao X=[506..996] phía trên Y=[350..1190] (khe 12 mm tại X=494..506!), thụt vào X=[780..996] phía dưới Y=[4..350]
      'N11 G00 X780.0 Y4.0',
      'N12 T01',
      'N13 G01 X996.0 Y4.0',
      'N14 G01 X996.0 Y1190.0',
      'N15 G01 X506.0 Y1190.0',
      'N16 G01 X506.0 Y350.0',
      'N17 G01 X780.0 Y350.0',
      'N18 G01 X780.0 Y4.0',
      'N19 T02',
      'N20 G00 X1000.0 Y0.0',
      'N21 T01',
      'N22 G01 X1000.0 Y1204.0',
      'N23 T02',
      'N24 M03',
    ];
    const synthVal = validateSheet(parseSeYoungCnc(`${synthLines.join('\r\n')}\r\n`), {
      maxY: 1200,
      excludeRipCutFromYCheck: true,
    });
    const synthRem = computeRemnantPlan(synthVal, {
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });
    for (const c of synthRem.reliefContours) {
      // Tuyệt đối không được đục mồi trong miệng khe 12 mm [494..506] tại Y >= 340
      const inNarrowMouth =
        c.startPoint.x >= 490 && c.startPoint.x <= 510 && c.startPoint.y >= 340;
      expect(inNarrowMouth).toBe(false);
    }
  });

  it('Test 6 (280.CNC, 288.CNC) — Vá Khoanh bám biên: mở rộng hình thang vuông góc nhọn biên Dưới (280 dừng Y=4.0 mm giữ liền khung dưới) & góc dưới-trái (288 mảng sạch >= 0.12 m²)', () => {
    // 280.CNC: hình thang vuông góc nhọn biên Dưới (diện tích >= 0.30 m², dừng ở Y=4.0 mm giữ liền khung dưới)
    const { validation: v280 } = loadAdjusted('280.CNC');
    const rem280 = computeRemnantPlan(v280, {
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });
    const bottomTrap280 = rem280.extendedPolygons.find(
      (e) => e.bounds.x1 >= 4300 && e.bounds.y1 <= 10,
    );
    expect(bottomTrap280).toBeDefined();
    expect(bottomTrap280.areaM2).toBeGreaterThanOrEqual(0.30);
    expect(bottomTrap280.bounds.y1).toBeCloseTo(4.0, 1);
    expect(bottomTrap280.minClearanceMm).toBeGreaterThanOrEqual(4.0);
    expect(rem280.minRemnantClearanceMm).toBeGreaterThanOrEqual(4.0);
    expect(rem280.reliefContours).toHaveLength(0);
    // Kiểm tra mọi đường cắt tôn thừa của mảng góc nhọn biên Dưới 280 đều dừng ở Y >= 4.0 mm (giữ liền thanh viền Dưới Y=0..4 mm)
    for (const c of rem280.remnantContours) {
      if (c.remnantId !== bottomTrap280.id) continue;
      for (const s of c.segments) {
        expect(s.from.y).toBeGreaterThanOrEqual(3.9);
        expect(s.to.y).toBeGreaterThanOrEqual(3.9);
      }
    }

    // 288.CNC: hình thang vuông sạch góc dưới-trái (>= 0.12 m², khe >= 4 mm) ở cả CONTOUR_EXTEND và SMART
    const { validation: v288 } = loadAdjusted('288.CNC');
    for (const mode of [REMNANT_MODES.CONTOUR_EXTEND, REMNANT_MODES.SMART]) {
      const rem288 = computeRemnantPlan(v288, { remnantMode: mode, maxY: 1200 });
      const blTrap = rem288.extendedPolygons.find(
        (e) => e.bounds.x1 <= 1 && e.bounds.y1 <= 5,
      );
      expect(blTrap, `288.CNC (${mode}) phải có hình thang vuông góc dưới-trái`).toBeDefined();
      expect(blTrap.areaM2).toBeGreaterThanOrEqual(0.12);
      expect(blTrap.minClearanceMm).toBeGreaterThanOrEqual(4.0);
      expect(rem288.minRemnantClearanceMm).toBeGreaterThanOrEqual(4.0);
    }
  });

  it('Test 7 (289.CNC, 290.CNC) — Vá Tôn thừa trong lỗ: bỏ hẳn mọi lỗ đã có phôi Cấp 2 lồng bên trong, chỉ giữ lỗ trống hoàn toàn >= 100x500 mm kèm biên lỗ thực tế', () => {
    // 289.CNC: cả 2 lỗ đều có phôi Cấp 2 (#1, #4) -> 0 Tôn thừa trong lỗ
    const { validation: v289 } = loadAdjusted('289.CNC');
    const rem289 = computeRemnantPlan(v289, { remnantMode: REMNANT_MODES.SMART, maxY: 1200 });
    expect(rem289.inHoleRemnants).toHaveLength(0);
    expect(rem289.inHoleAreaM2).toBe(0);
    expect(rem289.reliefContours).toHaveLength(0);

    // 290.CNC: chỉ giữ đúng 2 lỗ trái trống hoàn toàn (#1, #3), bỏ 2 lỗ phải đã có phôi Cấp 2 (#5, #8)
    const { validation: v290 } = loadAdjusted('290.CNC');
    const rem290 = computeRemnantPlan(v290, { remnantMode: REMNANT_MODES.SMART, maxY: 1200 });
    expect(rem290.inHoleRemnants).toHaveLength(2);
    for (const hRem of rem290.inHoleRemnants) {
      expect(hRem.isFullHole).toBe(true);
      expect(hRem.cutLengthMm).toBe(0);
      expect(hRem.contour?.segments?.length).toBeGreaterThanOrEqual(4);
      expect(hRem.width).toBeCloseTo(1055, 0);
      expect(hRem.height).toBeCloseTo(700, 0);
    }
  });

  it('Test 8 (Toàn cục 17 tệp) — Hiệu năng Auto-Pilot + 0 va chạm phôi/tôn thừa + 0 đục mồi ngoài khổ tôn + chuẩn SeYoung', () => {
    const t0 = performance.now();
    for (const filename of ALL_SEVENTEEN_FILES) {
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
    // Khóa hiệu năng nạp lô 17 tệp mượt mà
    expect(elapsedMs).toBeLessThan(15000);
  }, 30000);
});
