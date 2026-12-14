import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CNC_GUARDRAILS,
  OPTIMIZE_MODES,
  REMNANT_MODES,
  adjustRipCut,
  checkContoursIntrudeParts,
  clampRemnantRectEdge,
  compareCuttingModes,
  computeRemnantPlan,
  generateSeYoungCnc,
  measureMinClearanceToParts,
  optimizeCuttingPath,
  parseSeYoungCnc,
  validateSheet,
} from '../../src/core/index.js';

const FIXTURES_DIR = resolve(process.cwd(), 'tests/fixtures/cnc');

function loadFixture(filename) {
  return readFileSync(resolve(FIXTURES_DIR, filename), 'utf8');
}

function assertValidSeYoungOutput(cncText) {
  expect(cncText.includes('\r\n')).toBe(true);
  expect(cncText.endsWith('\r\n')).toBe(true);
  expect(cncText.includes('-0.0')).toBe(false);
  expect(cncText.includes('G00 X0.0 Y0.0 Z0.0')).toBe(false);

  const lines = cncText.trimEnd().split('\r\n');
  expect(lines[0].startsWith('N00 ')).toBe(true);
  expect(lines[lines.length - 2]).toMatch(/^N\d+\s+T02$/);
  expect(lines[lines.length - 1]).toMatch(/^N\d+\s+M03$/);

  for (const line of lines) {
    const tokens = line.match(/[XYZR][+-]?\d+(?:\.\d+)?/g) || [];
    for (const token of tokens) {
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

function assertFullRipCutAtEnd(contours, expectedX, expectedYLow, expectedYHigh) {
  const last = contours[contours.length - 1];
  expect(last.role).toBe('rip_cut');
  expect(last.startPoint.x).toBeCloseTo(expectedX, 1);
  expect(last.endPoint.x).toBeCloseTo(expectedX, 1);
  const yMin = Math.min(last.startPoint.y, last.endPoint.y);
  const yMax = Math.max(last.startPoint.y, last.endPoint.y);
  expect(yMin).toBeCloseTo(expectedYLow, 1);
  expect(yMax).toBeCloseTo(expectedYHigh, 1);
}

describe('remnantOptimizer + Lập lịch đồng bộ cuốn chiếu (Đợt 3B)', () => {
  it('Golden Test 197.CNC — Chế độ 1 (2 tầng): giữ chữ nhật đạt ngưỡng X>=500 & Y>=100 (khe >= 4 mm), Tầng 2 băm xương chạm biên tôn thực (0..1204) & không phạm phôi, cắt đứt luôn nguyên vẹn', () => {
    const parsed = parseSeYoungCnc(loadFixture('197.CNC'));
    const { program } = adjustRipCut(parsed);
    const validation = validateSheet(program, { maxY: 1200, excludeRipCutFromYCheck: true });

    const plan = computeRemnantPlan(validation, {
      remnantMode: REMNANT_MODES.RECTANGLE,
      maxY: 1200,
      clearanceMm: 4,
      minRectXMm: 500,
      minRectYMm: 100,
      maxSegmentLengthMm: 3000,
    });

    expect(plan.effectiveMode).toBe(REMNANT_MODES.RECTANGLE);
    expect(plan.scanBounds.maxX).toBeCloseTo(6008.9, 1);
    expect(plan.scanBounds.actualYMin).toBeCloseTo(0, 1);
    expect(plan.scanBounds.actualYMax).toBeCloseTo(1204, 1);

    // Tầng 1: chỉ giữ hình chữ nhật đạt chuẩn X >= 500 mm, Y >= 100 mm
    expect(plan.rects.length).toBeGreaterThanOrEqual(1);
    for (const r of plan.rects) {
      expect(r.width).toBeGreaterThanOrEqual(500);
      expect(r.height).toBeGreaterThanOrEqual(100);
      expect(r.x1).toBeGreaterThanOrEqual(0);
      expect(r.x2).toBeLessThanOrEqual(6008.9);
      expect(r.y1).toBeGreaterThanOrEqual(0);
      expect(r.y2).toBeLessThanOrEqual(1200);
    }
    expect(plan.totalRemnantAreaM2).toBeGreaterThan(1.4);

    // Khe Tầng 1 bắt buộc >= 4 mm tới mọi chi tiết
    expect(plan.minRemnantClearanceMm).toBeGreaterThanOrEqual(CNC_GUARDRAILS.MIN_REMNANT_GAP_MM);
    expect(measureMinClearanceToParts(plan.remnantContours, validation.parts)).toBeGreaterThanOrEqual(4);

    // Tầng 2: băm xương tự động kết hợp trên phần dải rác còn lại, chạm biên tôn thực (0..1204) và 0% xâm nhập lòng phôi
    expect(plan.chopContours.length).toBeGreaterThan(0);
    expect(plan.chopIntrusionCount).toBe(0);
    expect(checkContoursIntrudeParts(plan.chopContours, validation.parts)).toHaveLength(0);
    const chopYs = plan.chopContours.flatMap((c) => [c.startPoint.y, c.endPoint.y]);
    expect(Math.max(...chopYs)).toBeCloseTo(1204, 1);
    expect(Math.min(...chopYs)).toBeCloseTo(0, 1);

    // Tối ưu đồng bộ cuốn chiếu: đường cắt đứt cuối tấm bắt buộc cắt trọn vẹn 0..1204, không bị cắt ngắn
    const opt = optimizeCuttingPath(program, {
      mode: OPTIMIZE_MODES.SHORTEST_FREE,
      safeCutEnabled: true,
      remnantMode: REMNANT_MODES.RECTANGLE,
      maxY: 1200,
      remnantClearanceMm: 4,
    });
    assertNonDecreasingPartMinX(opt.program.contours);
    assertFullRipCutAtEnd(opt.program.contours, 6008.9, 0, 1204);

    // Nhát băm xương phải được chèn cuốn chiếu trước chi tiết cuối cùng (không dồn toàn bộ ra cuối tấm)
    const lastPartIdx = opt.program.contours
      .map((c, idx) => (c.role === 'part' ? idx : -1))
      .filter((i) => i >= 0)
      .pop();
    const interleavedChops = opt.program.contours.filter(
      (c, idx) => c.role === 'skeleton_chop' && idx < lastPartIdx,
    );
    expect(interleavedChops.length).toBeGreaterThan(plan.chopContours.length * 0.5);

    // Xuất mã .CNC đạt chuẩn 1 chữ số thập phân
    const output = generateSeYoungCnc(opt.program);
    assertValidSeYoungOutput(output);
    const reparsed = parseSeYoungCnc(output);
    expect(reparsed.ignoredLines).toHaveLength(0);
    expect(reparsed.contours.length).toBe(opt.program.contours.length);
  });

  it('Golden Test 197.CNC — Chế độ 2 (Bám biên giãn thực + Băm xương): hỗ trợ đủ đường thẳng, đường chéo và cung tròn G02/G03 cách chi tiết >= 4 mm', () => {
    const parsed = parseSeYoungCnc(loadFixture('197.CNC'));
    const { program } = adjustRipCut(parsed);
    const validation = validateSheet(program, { maxY: 1200, excludeRipCutFromYCheck: true });

    const plan = computeRemnantPlan(validation, {
      remnantMode: REMNANT_MODES.CONTOUR_FOLLOW,
      maxY: 1200,
      clearanceMm: 4,
      minRectXMm: 500,
      minRectYMm: 100,
      maxSegmentLengthMm: 3000,
      roundCorners: true,
    });

    expect(plan.effectiveMode).toBe(REMNANT_MODES.CONTOUR_FOLLOW);
    expect(plan.polygons.length).toBeGreaterThanOrEqual(1);
    expect(plan.totalRemnantAreaM2).toBeGreaterThan(1.5);
    expect(plan.minRemnantClearanceMm).toBeGreaterThanOrEqual(4);
    expect(plan.chopIntrusionCount).toBe(0);

    // Xác minh bám biên giãn thực sinh ra đủ cả: đoạn thẳng, đoạn chéo và cung tròn G02/G03
    const allSegs = plan.remnantContours.flatMap((c) => c.segments);
    const hasStraight = allSegs.some(
      (s) => s.type === 'G01' && (Math.abs(s.from.x - s.to.x) < 0.2 || Math.abs(s.from.y - s.to.y) < 0.2),
    );
    const hasDiagonal = allSegs.some(
      (s) => s.type === 'G01' && Math.abs(s.from.x - s.to.x) > 1 && Math.abs(s.from.y - s.to.y) > 1,
    );
    const hasArc = allSegs.some((s) => s.type === 'G02' || s.type === 'G03');
    expect(hasStraight).toBe(true);
    expect(hasDiagonal).toBe(true);
    expect(hasArc).toBe(true);

    // Vùng trống dài > 3000 mm -> tự chia đoạn
    expect(plan.splitLines.length).toBeGreaterThanOrEqual(1);

    const opt = optimizeCuttingPath(program, {
      mode: OPTIMIZE_MODES.CLUSTER_ZIGZAG,
      safeCutEnabled: true,
      remnantMode: REMNANT_MODES.CONTOUR_FOLLOW,
      maxY: 1200,
      remnantClearanceMm: 4,
      remnantRoundCorners: true,
    });
    assertNonDecreasingPartMinX(opt.program.contours);
    assertFullRipCutAtEnd(opt.program.contours, 6008.9, 0, 1204);
    assertValidSeYoungOutput(generateSeYoungCnc(opt.program));
  });

  it('Golden Test 16617.CNC — Tầng 1 không giữ mẩu nhỏ < 500×100, Tầng 2 băm xương bước 500 mm chạm biên tôn thực (0..1204), 0 xâm nhập 49 chi tiết, cuốn chiếu đồng bộ', () => {
    const parsed = parseSeYoungCnc(loadFixture('16617.CNC'));
    const { program } = adjustRipCut(parsed);
    const validation = validateSheet(program, { maxY: 1200, excludeRipCutFromYCheck: true });

    const plan = computeRemnantPlan(validation, {
      remnantMode: REMNANT_MODES.RECTANGLE,
      maxY: 1200,
      clearanceMm: 4,
      minRectXMm: 500,
      minRectYMm: 100,
      chopStepMm: 500,
    });

    // Trên 16617.CNC mọi khoảng trống đều nhỏ hơn 500 mm theo X -> Tầng 1 giữ 0 mảng, tự chuyển Tầng 2 băm xương
    expect(plan.rects).toHaveLength(0);
    expect(plan.effectiveMode).toBe(REMNANT_MODES.SKELETON_CHOP);
    expect(plan.autoFallbackToChopOnly).toBe(true);
    expect(plan.chopContours.length).toBeGreaterThanOrEqual(15);
    expect(plan.chopIntrusionCount).toBe(0);
    expect(checkContoursIntrudeParts(plan.chopContours, validation.parts)).toHaveLength(0);

    // Nhát băm xương phải chạm sát biên tôn thực tế (0.0 và 1204.0)
    const chopYs = plan.chopContours.flatMap((c) => [c.startPoint.y, c.endPoint.y]);
    expect(Math.max(...chopYs)).toBeCloseTo(1204, 1);
    expect(Math.min(...chopYs)).toBeCloseTo(0, 1);

    const opt = optimizeCuttingPath(program, {
      mode: OPTIMIZE_MODES.SHORTEST_FREE,
      safeCutEnabled: true,
      remnantMode: REMNANT_MODES.SKELETON_CHOP,
      maxY: 1200,
      skeletonChopStepMm: 500,
    });

    assertNonDecreasingPartMinX(opt.program.contours);
    assertFullRipCutAtEnd(opt.program.contours, 5996.7, 0, 1204);

    // Xác minh băm xương cuốn chiếu xen kẽ (phần lớn nhát băm cắt trước chi tiết cuối cùng)
    const lastPartIdx = opt.program.contours
      .map((c, idx) => (c.role === 'part' ? idx : -1))
      .filter((i) => i >= 0)
      .pop();
    const interleavedChops = opt.program.contours.filter(
      (c, idx) => c.role === 'skeleton_chop' && idx < lastPartIdx,
    );
    expect(interleavedChops.length).toBeGreaterThan(plan.chopContours.length * 0.7);

    assertValidSeYoungOutput(generateSeYoungCnc(opt.program));
  });

  it('Tách riêng thống kê: Cột % So Sánh KHÔNG ĐỔI khi bật/tắt hoặc đổi chế độ Tôn thừa, đồng thời trả riêng Hành trình cắt tôn thừa', () => {
    const parsed = parseSeYoungCnc(loadFixture('197.CNC'));
    const { program } = adjustRipCut(parsed);

    const cmpOff = compareCuttingModes(program, {
      safeCutEnabled: true,
      remnantMode: REMNANT_MODES.OFF,
    });

    for (const mode of [
      REMNANT_MODES.RECTANGLE,
      REMNANT_MODES.CONTOUR_FOLLOW,
      REMNANT_MODES.SKELETON_CHOP,
    ]) {
      const cmpOn = compareCuttingModes(program, {
        safeCutEnabled: true,
        remnantMode: mode,
        maxY: 1200,
        remnantClearanceMm: 4,
      });

      // Mọi dòng trong bảng So Sánh phải giữ nguyên 100% số liệu & % chênh lệch chu trình cắt chi tiết
      expect(cmpOn.comparisonRows).toHaveLength(cmpOff.comparisonRows.length);
      for (let i = 0; i < cmpOff.comparisonRows.length; i += 1) {
        expect(cmpOn.comparisonRows[i].totalDiffPercent).toBe(
          cmpOff.comparisonRows[i].totalDiffPercent,
        );
        expect(cmpOn.comparisonRows[i].metrics.totalDistance).toBe(
          cmpOff.comparisonRows[i].metrics.totalDistance,
        );
        expect(cmpOn.comparisonRows[i].metrics.rapidDistance).toBe(
          cmpOff.comparisonRows[i].metrics.rapidDistance,
        );
      }

      // Chỉ số "Hành trình cắt tôn thừa" tách riêng phải dương và đầy đủ
      const travel = cmpOn.modes[OPTIMIZE_MODES.SHORTEST_FREE].remnantTravelMetrics;
      expect(travel).not.toBeNull();
      expect(travel.cutDistance).toBeGreaterThan(0);
      expect(travel.totalAddedDistance).toBeGreaterThan(0);
      expect(travel.pierceCount).toBeGreaterThan(0);
    }
  });

  it('Kéo thả chỉnh 4 cạnh khung chữ nhật tôn thừa (clampRemnantRectEdge): khóa không chạm phôi >= 4 mm và không vượt khổ', () => {
    const parsed = parseSeYoungCnc(loadFixture('197.CNC'));
    const { program } = adjustRipCut(parsed);
    const validation = validateSheet(program, { maxY: 1200, excludeRipCutFromYCheck: true });
    const plan = computeRemnantPlan(validation, {
      remnantMode: REMNANT_MODES.RECTANGLE,
      maxY: 1200,
      clearanceMm: 4,
    });

    const rect1 = plan.rects[0];
    const draggedBottom = clampRemnantRectEdge(rect1, 'y1', 200, validation, {
      maxY: 1200,
      clearanceMm: 4,
      otherRects: plan.rects,
    });
    expect(draggedBottom.minClearanceMm).toBeGreaterThanOrEqual(4);
    expect(draggedBottom.y1).toBeGreaterThanOrEqual(676);

    const draggedTop = clampRemnantRectEdge(rect1, 'y2', 1400, validation, {
      maxY: 1200,
      clearanceMm: 4,
      otherRects: plan.rects,
    });
    expect(draggedTop.y2).toBeLessThanOrEqual(1200);
  });
});
