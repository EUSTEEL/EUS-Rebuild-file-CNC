import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CNC_GUARDRAILS,
  OPTIMIZE_MODES,
  REMNANT_MODES,
  adjustRipCut,
  clampRemnantRectEdge,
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

function assertAllCutPointsWithinBounds(contours, minX, maxX, minY, maxY) {
  for (const contour of contours) {
    for (const seg of contour.segments) {
      for (const pt of [seg.from, seg.to]) {
        expect(pt.x).toBeGreaterThanOrEqual(minX - 0.05);
        expect(pt.x).toBeLessThanOrEqual(maxX + 0.05);
        expect(pt.y).toBeGreaterThanOrEqual(minY - 0.05);
        expect(pt.y).toBeLessThanOrEqual(maxY + 0.05);
      }
    }
  }
}

describe('remnantOptimizer (3 chế độ Tôn thừa & Băm xương — khóa khe >= 4 mm, không vượt khổ, cắt ngắn cắt đứt)', () => {
  it('Golden Test 197.CNC — Chế độ 1 (Khoanh chữ nhật lớn nhất): tìm đúng vùng góc trên-phải, khe >= 4 mm, không vượt khổ, tự cắt ngắn đường cắt đứt', () => {
    const parsed = parseSeYoungCnc(loadFixture('197.CNC'));
    const { program } = adjustRipCut(parsed);
    const validation = validateSheet(program, { maxY: 1200, excludeRipCutFromYCheck: true });

    const plan = computeRemnantPlan(validation, {
      remnantMode: REMNANT_MODES.RECTANGLE,
      maxY: 1200,
      clearanceMm: 4,
      minRectWidthMm: 150,
      minRectHeightMm: 150,
      maxSegmentLengthMm: 3000,
    });

    expect(plan.effectiveMode).toBe(REMNANT_MODES.RECTANGLE);
    expect(plan.autoActivatedChop).toBe(false);
    expect(plan.scanBounds.maxX).toBeCloseTo(6008.9, 1);
    expect(plan.scanBounds.maxY).toBe(1200);
    expect(plan.rects.length).toBeGreaterThanOrEqual(1);

    // Hình chữ nhật lớn nhất phải nằm ở góc trên-phải (X > 2688, Y > 670 đến 1200)
    const largest = [...plan.rects].sort((a, b) => b.areaMm2 - a.areaMm2)[0];
    expect(largest.x1).toBeGreaterThanOrEqual(2692);
    expect(largest.x2).toBeLessThanOrEqual(6008.9);
    expect(largest.y1).toBeGreaterThanOrEqual(675);
    expect(largest.y2).toBeCloseTo(1200, 1);
    expect(largest.width).toBeGreaterThan(2500);
    expect(largest.height).toBeGreaterThan(500);
    expect(plan.totalRemnantAreaM2).toBeGreaterThan(1.4);

    // Khóa khe an toàn >= 4 mm tới mọi chi tiết và nằm gọn trong khổ [0..6008.9] x [0..1200]
    expect(plan.minActualClearanceMm).toBeGreaterThanOrEqual(CNC_GUARDRAILS.MIN_REMNANT_GAP_MM);
    const verifiedClearance = measureMinClearanceToParts(plan.cutContours, validation.parts);
    expect(verifiedClearance).toBeGreaterThanOrEqual(4);
    assertAllCutPointsWithinBounds(plan.cutContours, 0, 6008.9, 0, 1200);

    // Tự cắt ngắn đường cắt đứt cuối tấm vì mảng tôn thừa chạm X = 6008.9
    expect(plan.ripCutTrim).not.toBeNull();
    expect(plan.ripCutTrim.wasTrimmed).toBe(true);
    expect(plan.ripCutTrim.remainingSpan).toBeLessThan(plan.ripCutTrim.originalSpan);

    // Nếu truyền khe < 4 mm vẫn bắt buộc khóa cứng về >= 4 mm
    const enforcedPlan = computeRemnantPlan(validation, {
      remnantMode: REMNANT_MODES.RECTANGLE,
      maxY: 1200,
      clearanceMm: 1.5,
    });
    expect(enforcedPlan.clearanceMm).toBe(4);
    expect(enforcedPlan.minActualClearanceMm).toBeGreaterThanOrEqual(4);

    // Kiểm tra tự chia đoạn khi chiều dài khung > maxSegmentLengthMm (ví dụ 1500 mm)
    const splitPlan = computeRemnantPlan(validation, {
      remnantMode: REMNANT_MODES.RECTANGLE,
      maxY: 1200,
      clearanceMm: 4,
      maxSegmentLengthMm: 1500,
    });
    expect(splitPlan.splitLines.length).toBeGreaterThanOrEqual(1);
    for (const segRect of splitPlan.segmentedRects) {
      expect(segRect.width).toBeLessThanOrEqual(1500.2);
    }

    // Kiểm tra ghép vào tối ưu đường cắt và xuất mã .CNC chuẩn 1 chữ số thập phân
    const opt = optimizeCuttingPath(program, {
      mode: OPTIMIZE_MODES.SHORTEST_FREE,
      safeCutEnabled: true,
      remnantMode: REMNANT_MODES.RECTANGLE,
      maxY: 1200,
      remnantClearanceMm: 4,
    });
    const output = generateSeYoungCnc(opt.program);
    assertValidSeYoungOutput(output);
    const reparsed = parseSeYoungCnc(output);
    expect(reparsed.ignoredLines).toHaveLength(0);
    expect(reparsed.contours.length).toBe(opt.program.contours.length);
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
    // Kéo cạnh y1 xuống sâu chạm thẳng vào chi tiết phía dưới (y = 200) -> phải dừng lại giữ khe >= 4 mm
    const draggedBottom = clampRemnantRectEdge(rect1, 'y1', 200, validation, {
      maxY: 1200,
      clearanceMm: 4,
      otherRects: plan.rects,
    });
    expect(draggedBottom.minClearanceMm).toBeGreaterThanOrEqual(4);
    expect(draggedBottom.y1).toBeGreaterThanOrEqual(676);

    // Kéo cạnh y2 vượt khổ chuẩn (y = 1400) -> phải khóa cứng tại 1200
    const draggedTop = clampRemnantRectEdge(rect1, 'y2', 1400, validation, {
      maxY: 1200,
      clearanceMm: 4,
      otherRects: plan.rects,
    });
    expect(draggedTop.y2).toBeLessThanOrEqual(1200);

    // Kéo cạnh x1 lùi vào chi tiết bên trái (x = 2000) -> phải dừng lại giữ khe >= 4 mm
    const draggedLeft = clampRemnantRectEdge(rect1, 'x1', 2000, validation, {
      maxY: 1200,
      clearanceMm: 4,
      otherRects: plan.rects,
    });
    expect(draggedLeft.minClearanceMm).toBeGreaterThanOrEqual(4);
    expect(draggedLeft.x1).toBeGreaterThanOrEqual(2692);
  });

  it('Golden Test 197.CNC — Chế độ 2 (Cắt bám biên gấp khúc): bám sát đường bao >= 4 mm, hỗ trợ bo góc nhẹ & chia đoạn <= 3000 mm', () => {
    const parsed = parseSeYoungCnc(loadFixture('197.CNC'));
    const { program } = adjustRipCut(parsed);
    const validation = validateSheet(program, { maxY: 1200, excludeRipCutFromYCheck: true });

    const plan = computeRemnantPlan(validation, {
      remnantMode: REMNANT_MODES.CONTOUR_FOLLOW,
      maxY: 1200,
      clearanceMm: 4,
      maxSegmentLengthMm: 3000,
      roundCorners: true,
    });

    expect(plan.effectiveMode).toBe(REMNANT_MODES.CONTOUR_FOLLOW);
    expect(plan.polygons.length).toBeGreaterThanOrEqual(1);
    expect(plan.totalRemnantAreaM2).toBeGreaterThan(1.5);
    expect(plan.minActualClearanceMm).toBeGreaterThanOrEqual(4);
    assertAllCutPointsWithinBounds(plan.cutContours, 0, 6008.9, 0, 1200);

    // Vùng trống dài > 3000 mm nên phải sinh đường chia đoạn
    expect(plan.splitLines.length).toBeGreaterThanOrEqual(1);
    // Tự cắt ngắn đường cắt đứt cuối tấm
    expect(plan.ripCutTrim.wasTrimmed).toBe(true);

    // Xuất .CNC đạt chuẩn 1 chữ số thập phân
    const opt = optimizeCuttingPath(program, {
      mode: OPTIMIZE_MODES.CLUSTER_ZIGZAG,
      safeCutEnabled: true,
      remnantMode: REMNANT_MODES.CONTOUR_FOLLOW,
      maxY: 1200,
      remnantClearanceMm: 4,
      remnantRoundCorners: true,
    });
    const output = generateSeYoungCnc(opt.program);
    assertValidSeYoungOutput(output);
  });

  it('Golden Test 16617.CNC — Chế độ 3 (Băm dải xương phế liệu bước 500 mm): giữ khe >= 4 mm, không vượt khổ, xuất mã chuẩn 1 thập phân', () => {
    const parsed = parseSeYoungCnc(loadFixture('16617.CNC'));
    const { program } = adjustRipCut(parsed);
    const validation = validateSheet(program, { maxY: 1200, excludeRipCutFromYCheck: true });

    const plan = computeRemnantPlan(validation, {
      remnantMode: REMNANT_MODES.SKELETON_CHOP,
      maxY: 1200,
      clearanceMm: 4,
      chopStepMm: CNC_GUARDRAILS.SKELETON_CHOP_MM,
    });

    expect(plan.effectiveMode).toBe(REMNANT_MODES.SKELETON_CHOP);
    expect(plan.chopStepMm).toBe(500);
    expect(plan.cutContours.length).toBeGreaterThanOrEqual(8);
    expect(plan.minActualClearanceMm).toBeGreaterThanOrEqual(4);
    assertAllCutPointsWithinBounds(plan.cutContours, 0, 5996.7, 0, 1200);

    // Mọi đường băm phải nằm đúng trên các bội số bước 500 mm
    for (const c of plan.cutContours) {
      expect(c.role).toBe('skeleton_chop');
      expect(c.startPoint.x % 500).toBeCloseTo(0, 1);
      expect(c.endPoint.x).toBeCloseTo(c.startPoint.x, 1);
    }

    // Ghép vào tối ưu & xuất .CNC đạt chuẩn 1 chữ số thập phân, không về gốc
    const opt = optimizeCuttingPath(program, {
      mode: OPTIMIZE_MODES.SHORTEST_FREE,
      safeCutEnabled: true,
      remnantMode: REMNANT_MODES.SKELETON_CHOP,
      maxY: 1200,
      remnantClearanceMm: 4,
      skeletonChopStepMm: 500,
    });
    const output = generateSeYoungCnc(opt.program);
    assertValidSeYoungOutput(output);
    const reparsed = parseSeYoungCnc(output);
    expect(reparsed.ignoredLines).toHaveLength(0);
    expect(reparsed.contours.length).toBe(opt.program.contours.length);
  });

  it('Tự kích hoạt Chế độ 3 (Băm xương 500 mm) khi vùng dư lớn nhất < 100 mm', () => {
    // Tấm tổng hợp 1200 x 1200 được xếp gần kín, chỉ dư viền biên trên 40 mm (< 100 mm)
    const denseCnc = [
      'N00 G00 X10.0 Y10.0 Z0.0',
      'N01 T01',
      'N02 T10',
      'N03 G01 X1180.0 Y10.0 Z0.0',
      'N04 G01 X1180.0 Y1150.0 Z0.0',
      'N05 G01 X10.0 Y1150.0 Z0.0',
      'N06 G01 X10.0 Y10.0 Z0.0',
      'N07 T20',
      'N08 T02',
      'N09 G00 X1200.0 Y0.0 Z0.0',
      'N10 T01',
      'N11 T10',
      'N12 G01 X1200.0 Y1200.0 Z0.0',
      'N13 T20',
      'N14 T02',
      'N15 M03',
    ].join('\r\n');

    const parsed = parseSeYoungCnc(denseCnc);
    const plan = computeRemnantPlan(parsed, {
      remnantMode: REMNANT_MODES.RECTANGLE,
      maxY: 1200,
      clearanceMm: 4,
      autoChopWhenSmall: true,
      autoChopThresholdMm: 100,
    });

    expect(plan.largestEmptySquareMm).toBeLessThan(100);
    expect(plan.effectiveMode).toBe(REMNANT_MODES.SKELETON_CHOP);
    expect(plan.autoActivatedChop).toBe(true);
    expect(plan.cutContours.length).toBeGreaterThanOrEqual(2);
    expect(plan.minActualClearanceMm).toBeGreaterThanOrEqual(4);
  });
});
