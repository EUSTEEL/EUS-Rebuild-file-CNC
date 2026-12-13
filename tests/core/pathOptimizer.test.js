import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CNC_GUARDRAILS,
  OPTIMIZE_MODES,
  adjustRipCut,
  buildSimulationTimeline,
  compareCuttingModes,
  detectSmallPartIds,
  findNearestStartOnHole,
  findPartAtPoint,
  generateSeYoungCnc,
  optimizeCuttingPath,
  parseSeYoungCnc,
  reanchorContourAtCleanG01,
  sampleTimelineAtDistance,
  validateSheet,
} from '../../src/core/index.js';

const FIXTURES_DIR = resolve(process.cwd(), 'tests/fixtures/cnc');

function loadFixture(filename) {
  return readFileSync(resolve(FIXTURES_DIR, filename), 'utf8');
}

function assertValidSeYoungFormatNoReturnHome(cncText) {
  expect(cncText.includes('\r\n')).toBe(true);
  expect(cncText.endsWith('\r\n')).toBe(true);
  expect(cncText.includes('-0.0')).toBe(false);
  // Bỏ hẳn lệnh về gốc G00 X0.0 Y0.0 Z0.0 ở cuối tệp
  expect(cncText.includes('G00 X0.0 Y0.0 Z0.0')).toBe(false);

  const lines = cncText.trimEnd().split('\r\n');
  expect(lines[0].startsWith('N00 ')).toBe(true);
  expect(lines[lines.length - 2]).toMatch(/^N\d+\s+T02$/);
  expect(lines[lines.length - 1]).toMatch(/^N\d+\s+M03$/);

  for (const line of lines) {
    const coordTokens = line.match(/[XYZR][+-]?\d+(?:\.\d+)?/g) || [];
    for (const token of coordTokens) {
      expect(token).toMatch(/^[XYZR]-?\d+\.\d$/);
    }
  }
}

function assertNonDecreasingPartMinX(contours) {
  const parts = contours.filter((c) => c.role === 'part');
  for (let i = 1; i < parts.length; i += 1) {
    expect(parts[i].partMinX).toBeGreaterThanOrEqual(parts[i - 1].partMinX - 0.15);
  }
}

describe('pathOptimizer (Hệ trục chuẩn Bodor — Cắt An Toàn, mở góc cung, Gap mới, bỏ G00 về gốc)', () => {
  it('Golden Test 197.CNC: bỏ G00 về gốc, Cắt An Toàn khóa X_min không giảm, CĐ 3 < CĐ 1 & CĐ 2 (cả khi bật/tắt Cắt An Toàn)', () => {
    const parsed = parseSeYoungCnc(loadFixture('197.CNC'));
    const { program } = adjustRipCut(parsed);

    for (const safeCutEnabled of [true, false]) {
      const cmp = compareCuttingModes(program, {
        holesFirst: true,
        safeCutEnabled,
        microJointEnabled: false,
        bridgeCutEnabled: false,
      });

      expect(cmp.comparisonRows).toHaveLength(4);
      const origRapid = cmp.original.metrics.rapidDistance;

      for (const modeId of Object.values(OPTIMIZE_MODES)) {
        const res = cmp.modes[modeId];
        expect(res.metrics.rapidDistance).toBeLessThan(origRapid);
        expect(res.metrics.totalDistance).toBeLessThan(cmp.original.metrics.totalDistance);

        // Điểm cắt đầu tiên ở đầu tấm (X < 1500mm) và đường cắt đứt cuối tấm đặt ở cuối
        expect(res.program.contours[0].startPoint.x).toBeLessThan(1500);
        const lastContour = res.program.contours[res.program.contours.length - 1];
        expect(lastContour.role).toBe('rip_cut');
        expect(lastContour.startPoint.x).toBeCloseTo(6008.9, 1);

        // Khi bật Cắt An Toàn: X_min mọi chi tiết luôn không giảm (x2 >= x1)
        if (safeCutEnabled) {
          assertNonDecreasingPartMinX(res.program.contours);
        }

        // Bảo toàn đủ 8 cung tròn G03 của 2 lỗ R6.5
        const arcCount = res.program.contours.reduce(
          (sum, c) => sum + c.segments.filter((s) => s.type === 'G02' || s.type === 'G03').length,
          0,
        );
        expect(arcCount).toBe(8);

        // Xuất .CNC đạt chuẩn 1 thập phân và KHÔNG chứa G00 X0.0 Y0.0 Z0.0
        const output = generateSeYoungCnc(res.program);
        assertValidSeYoungFormatNoReturnHome(output);
        const reparsed = parseSeYoungCnc(output);
        expect(reparsed.ignoredLines).toHaveLength(0);
        expect(reparsed.contours).toHaveLength(res.program.contours.length);

        // Mọi lỗ (role === 'hole') phải cắt trước chi tiết mẹ khi holesFirst = true
        for (let i = 0; i < res.program.contours.length; i += 1) {
          const c = res.program.contours[i];
          if (c.role !== 'hole') continue;
          const firstParentIdx = res.program.contours.findIndex(
            (other) => other.role === 'part' && other.partId === c.parentId,
          );
          expect(firstParentIdx).toBeGreaterThan(i);
        }
      }

      // Khóa bất đẳng thức: Tổng Không Tải CĐ 3 ngắn hơn cả CĐ 1 và CĐ 2
      const m1 = cmp.modes[OPTIMIZE_MODES.CLUSTER_ZIGZAG].metrics;
      const m2 = cmp.modes[OPTIMIZE_MODES.NEAREST_PART].metrics;
      const m3 = cmp.modes[OPTIMIZE_MODES.SHORTEST_FREE].metrics;
      expect(m3.rapidDistance).toBeLessThan(m1.rapidDistance);
      expect(m3.rapidDistance).toBeLessThan(m2.rapidDistance);
    }
  });

  it('Golden Test 16617.CNC: khóa X_min không giảm khi bật Cắt An Toàn, CĐ 3 < CĐ 1 & CĐ 2, bảo toàn 10 cung G02/G03', () => {
    const parsed = parseSeYoungCnc(loadFixture('16617.CNC'));
    const { program } = adjustRipCut(parsed);

    for (const safeCutEnabled of [true, false]) {
      const cmp = compareCuttingModes(program, {
        holesFirst: true,
        safeCutEnabled,
        microJointEnabled: false,
        bridgeCutEnabled: false,
      });

      const origRapid = cmp.original.metrics.rapidDistance;
      const m1 = cmp.modes[OPTIMIZE_MODES.CLUSTER_ZIGZAG].metrics;
      const m2 = cmp.modes[OPTIMIZE_MODES.NEAREST_PART].metrics;
      const m3 = cmp.modes[OPTIMIZE_MODES.SHORTEST_FREE].metrics;

      expect(m1.rapidDistance).toBeLessThan(origRapid * 0.75);
      expect(m2.rapidDistance).toBeLessThan(origRapid * 0.75);
      expect(m3.rapidDistance).toBeLessThan(m1.rapidDistance);
      expect(m3.rapidDistance).toBeLessThan(m2.rapidDistance);

      for (const modeId of Object.values(OPTIMIZE_MODES)) {
        const res = cmp.modes[modeId];
        expect(res.program.contours[0].startPoint.x).toBeLessThan(1500);
        expect(res.program.contours[res.program.contours.length - 1].role).toBe('rip_cut');

        if (safeCutEnabled) {
          assertNonDecreasingPartMinX(res.program.contours);
        }

        // Bảo toàn 10 cung tròn G02/G03
        const arcCount = res.program.contours.reduce(
          (sum, c) => sum + c.segments.filter((s) => s.type === 'G02' || s.type === 'G03').length,
          0,
        );
        expect(arcCount).toBe(10);

        const output = generateSeYoungCnc(res.program);
        assertValidSeYoungFormatNoReturnHome(output);
      }
    }
  });

  it('Gap giữ phôi mặc định Tắt và lọc tự động đúng theo điều kiện khung bao vuông (X <= 50mm HOẶC cả X và Y < 200mm)', () => {
    expect(CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.ENABLED).toBe(false);
    expect(CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.AUTO_MAX_X_MM).toBe(50);
    expect(CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.AUTO_BOTH_LT_MM).toBe(200);

    const syntheticParts = [
      // id=1: X=45 <= 50, Y=400 -> PHẢI chọn Gap (thỏa X <= 50)
      { id: 1, role: 'part', bounds: { width: 45, height: 400 } },
      // id=2: X=180 < 200, Y=190 < 200 -> PHẢI chọn Gap (thỏa cả X & Y < 200)
      { id: 2, role: 'part', bounds: { width: 180, height: 190 } },
      // id=3: X=60 > 50, Y=250 >= 200 -> KHÔNG chọn
      { id: 3, role: 'part', bounds: { width: 60, height: 250 } },
      // id=4: X=210 >= 200, Y=180 < 200 -> KHÔNG chọn (chỉ có Y < 200, X >= 200)
      { id: 4, role: 'part', bounds: { width: 210, height: 180 } },
      // id=5: X=50 <= 50, Y=220 -> PHẢI chọn (biên X == 50)
      { id: 5, role: 'part', bounds: { width: 50, height: 220 } },
    ];

    const matched = detectSmallPartIds(syntheticParts);
    expect(Array.from(matched).sort((a, b) => a - b)).toEqual([1, 2, 5]);

    // Tùy chỉnh ngưỡng (X <= 70 hoặc cả X & Y < 260) -> thêm id=3 và id=4
    const customMatched = detectSmallPartIds(syntheticParts, {
      smallPartMaxXMm: 70,
      smallPartBothLtMm: 260,
    });
    expect(Array.from(customMatched).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
  });

  it('Cho phép bắt đầu cắt trực tiếp tại điểm góc đầu/cuối cung tròn G02/G03 và lỗ ưu tiên điểm gần đầu cắt nhất', () => {
    // Chi tiết có cung tròn G03 nối góc (100, 0) -> (100, 40)
    const synthetic = parseSeYoungCnc([
      'N00 G00 X0.0 Y0.0 Z0.0',
      'N01 T01',
      'N02 T10',
      'N03 G01 X100.0 Y0.0 Z0.0',
      'N04 G03 X100.0 Y40.0 R20.0',
      'N05 G01 X0.0 Y40.0 Z0.0',
      'N06 G01 X0.0 Y0.0 Z0.0',
      'N07 T20',
      'N08 T02',
      'N09 M03',
    ].join('\r\n'));

    const contour = synthetic.contours[0];
    // Đầu cắt đang ở (102, 41) — sát góc cuối cung tròn (100, 40)
    const anchoredAtArcEnd = reanchorContourAtCleanG01(contour, { x: 102, y: 41 });
    expect(anchoredAtArcEnd.startPoint).toEqual({ x: 100, y: 40, z: 0 });

    // Đầu cắt đang ở (101, -1) — sát góc đầu cung tròn (100, 0) -> bắt đầu ngay cung G03
    const anchoredAtArcStart = reanchorContourAtCleanG01(contour, { x: 101, y: -1 });
    expect(anchoredAtArcStart.startPoint).toEqual({ x: 100, y: 0, z: 0 });
    expect(anchoredAtArcStart.segments[0].type).toBe('G03');

    // Cổ trổ / lỗ tyren tròn trên 197.CNC: khi đầu cắt ở (500, 253) phải chọn đỉnh gần nhất (504.6, 253.1)
    const parsed197 = parseSeYoungCnc(loadFixture('197.CNC'));
    const roundHole = parsed197.contours[0];
    const nearest = findNearestStartOnHole(roundHole, { x: 500, y: 253 });
    expect(nearest).not.toBeNull();
    expect(nearest.point.x).toBeCloseTo(504.6, 1);
    expect(nearest.point.y).toBeCloseTo(253.1, 1);
  });

  it('Cắt nối tiếp chi tiết mặc định Tắt; khi bật sẽ giảm điểm bắt đầu và tự bỏ qua chi tiết đang bật Gap', () => {
    const parsed = parseSeYoungCnc(loadFixture('197.CNC'));
    const { program } = adjustRipCut(parsed);

    const offRes = optimizeCuttingPath(program, {
      mode: OPTIMIZE_MODES.CLUSTER_ZIGZAG,
      safeCutEnabled: false,
      microJointEnabled: false,
      bridgeCutEnabled: false,
    });
    expect(offRes.bridges).toHaveLength(0);

    const onRes = optimizeCuttingPath(program, {
      mode: OPTIMIZE_MODES.CLUSTER_ZIGZAG,
      safeCutEnabled: false,
      microJointEnabled: false,
      bridgeCutEnabled: true,
    });
    expect(onRes.bridges.length).toBeGreaterThan(0);
    expect(onRes.metrics.pierceCount).toBeLessThan(offRes.metrics.pierceCount);

    const bridgedPartId = onRes.bridges[0].fromPartId;
    const withGapRes = optimizeCuttingPath(program, {
      mode: OPTIMIZE_MODES.CLUSTER_ZIGZAG,
      safeCutEnabled: false,
      microJointEnabled: true,
      microJointMm: 0.7,
      microJointOverrides: { [bridgedPartId]: true },
      bridgeCutEnabled: true,
    });

    expect(withGapRes.microJoints.some((m) => m.partId === bridgedPartId)).toBe(true);
    for (const br of withGapRes.bridges) {
      expect(br.fromPartId).not.toBe(bridgedPartId);
      expect(br.toPartId).not.toBe(bridgedPartId);
    }
  });

  it('Timeline mô phỏng không còn bước về gốc (0,0), hỗ trợ đặt điểm bắt đầu tùy chỉnh và findPartAtPoint', () => {
    const parsed = parseSeYoungCnc(loadFixture('197.CNC'));
    const { program } = adjustRipCut(parsed);
    const validation = validateSheet(program, { excludeRipCutFromYCheck: true });

    const samplePart = validation.parts[2];
    const customTarget = { x: samplePart.bounds.maxX, y: samplePart.bounds.maxY };

    const opt = optimizeCuttingPath(program, {
      mode: OPTIMIZE_MODES.CLUSTER_ZIGZAG,
      safeCutEnabled: true,
      customStartPoints: { [samplePart.id]: customTarget },
    });

    const pinnedContour = opt.program.contours.find((c) => c.partId === samplePart.id);
    expect(pinnedContour).toBeDefined();
    expect(pinnedContour.hasCustomStart).toBe(true);

    const timeline = buildSimulationTimeline(opt.program);
    expect(timeline.steps.some((s) => s.isReturnHome)).toBe(false);
    expect(timeline.totalLength).toBeCloseTo(opt.metrics.totalDistance, 0);

    // Kết thúc mô phỏng tại đầu cuối đường cắt đứt cuối tấm (X ≈ 6008.9), KHÔNG quay về (0,0)
    const atEnd = sampleTimelineAtDistance(timeline, timeline.totalLength);
    expect(atEnd.currentKind).toBe('done');
    expect(atEnd.point.x).toBeCloseTo(6008.9, 1);

    const cx = (samplePart.bounds.minX + samplePart.bounds.maxX) / 2;
    const cy = (samplePart.bounds.minY + samplePart.bounds.maxY) / 2;
    const hit = findPartAtPoint(validation, cx, cy);
    expect(hit).not.toBeNull();
    expect(hit.id).toBe(samplePart.id);
  });
});
