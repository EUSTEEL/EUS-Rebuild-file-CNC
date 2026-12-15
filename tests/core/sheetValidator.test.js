import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  computeArcBounds,
  parseSeYoungCnc,
  validateSheet,
} from '../../src/core/index.js';

const FIXTURES_DIR = resolve(process.cwd(), 'tests/fixtures/cnc');

function loadFixture(filename) {
  return readFileSync(resolve(FIXTURES_DIR, filename), 'utf8');
}

describe('sheetValidator (Bounding Box cung tròn, Khổ tôn, Bao chứa & Rip Cut)', () => {
  it('tính đúng bounding box cung G02/G03 vượt qua 2 điểm đầu mút (cực trị 90°)', () => {
    // Nửa đường tròn tâm (100, 100), R=50 đi từ (150, 100) đến (50, 100) theo chiều CCW (G03) -> đỉnh trên Y=150
    const boundsCCW = computeArcBounds({ x: 150, y: 100 }, { x: 50, y: 100 }, 50, 'G03');
    expect(boundsCCW.minX).toBeCloseTo(50, 3);
    expect(boundsCCW.maxX).toBeCloseTo(150, 3);
    expect(boundsCCW.minY).toBeCloseTo(100, 3);
    expect(boundsCCW.maxY).toBeCloseTo(150, 3);

    // Cùng 2 điểm nhưng đi CW (G02) -> đáy dưới Y=50
    const boundsCW = computeArcBounds({ x: 150, y: 100 }, { x: 50, y: 100 }, 50, 'G02');
    expect(boundsCW.minY).toBeCloseTo(50, 3);
    expect(boundsCW.maxY).toBeCloseTo(100, 3);
  });

  it('cảnh báo vượt khổ trục Y (mặc định 1200mm và tùy chỉnh) và chốt phụ trục X <= 6100mm', () => {
    const sample = parseSeYoungCnc([
      'N00 G00 X10.0 Y10.0 Z0.0',
      'N01 T01',
      'N02 T10',
      'N03 G01 X6120.0 Y10.0 Z0.0',
      'N04 G01 X6120.0 Y1205.5 Z0.0',
      'N05 G01 X10.0 Y1205.5 Z0.0',
      'N06 G01 X10.0 Y10.0 Z0.0',
      'N07 T20',
      'N08 T02',
      'N09 M03',
    ].join('\r\n'));

    const resDefault = validateSheet(sample);
    expect(resDefault.isValid).toBe(false);
    expect(resDefault.exceedsMaxY).toBe(true);
    expect(resDefault.exceedsMaxX).toBe(true);
    expect(resDefault.warnings.map((w) => w.code)).toEqual(['EXCEEDS_MAX_Y', 'EXCEEDS_MAX_X']);

    const resCustom = validateSheet(sample, { maxY: 1210, maxX: 6200 });
    expect(resCustom.isValid).toBe(true);
    expect(resCustom.warnings).toHaveLength(0);
  });

  it('Golden Test 197.CNC: nhận diện đúng 12 chi tiết + 2 lỗ R6.5 + Rip Cut X6008.9', () => {
    const parsed = parseSeYoungCnc(loadFixture('197.CNC'));
    const report = validateSheet(parsed);

    expect(report.isValid).toBe(true);
    expect(report.exceedsMaxY).toBe(false);
    expect(report.exceedsMaxX).toBe(false);

    expect(report.parts).toHaveLength(12);
    expect(report.holes).toHaveLength(2);
    expect(report.ripCut).not.toBeNull();
    expect(report.ripCut.contour.startPoint.x).toBeCloseTo(6008.9, 1);

    // Kiểm tra 2 lỗ đều có cung R6.5 và gắn parentId hợp lệ thuộc danh sách parts
    const partIds = new Set(report.parts.map((p) => p.id));
    for (const hole of report.holes) {
      expect(partIds.has(hole.parentId)).toBe(true);
      const arcs = hole.contour.segments.filter((s) => s.type === 'G02' || s.type === 'G03');
      expect(arcs).toHaveLength(4);
      for (const arc of arcs) {
        expect(arc.radius).toBe(6.5);
      }
    }

    // Kiểm tra tùy chỉnh khổ Y nhỏ hơn 1198.9 sẽ bật cảnh báo vượt khổ Y
    const tighter = validateSheet(parsed, { maxY: 1190, excludeRipCutFromYCheck: true });
    expect(tighter.exceedsMaxY).toBe(true);
  });

  it('Golden Test 16617.CNC: nhận diện đúng 49 chi tiết + 0 lỗ + Rip Cut X5996.7', () => {
    const parsed = parseSeYoungCnc(loadFixture('16617.CNC'));
    const report = validateSheet(parsed);

    expect(report.isValid).toBe(true);
    expect(report.hasCamductErrors).toBe(false);
    expect(report.camductErrors).toHaveLength(0);
    expect(report.parts).toHaveLength(49);
    expect(report.holes).toHaveLength(0);
    expect(report.ripCut).not.toBeNull();
    expect(report.ripCut.contour.startPoint.x).toBeCloseTo(5996.7, 1);
    expect(report.bounds.maxX).toBeCloseTo(5996.7, 1);
    expect(report.bounds.maxY).toBeCloseTo(1200.0, 1);
  });

  it('Bộ soi lỗi CAMduct: phát hiện đủ cả 4 loại lỗi (chi tiết hở, chi tiết đè/giao nhau, đường cắt lạ trong lòng, lỗ hở biên)', () => {
    const faultyCnc = [
      // Contour 1: Chi tiết kín #1 (100..500 x 100..400)
      'N00 G00 X100.0 Y100.0 Z0.0',
      'N01 T01',
      'N02 T10',
      'N03 G01 X500.0 Y100.0 Z0.0',
      'N04 G01 X500.0 Y400.0 Z0.0',
      'N05 G01 X100.0 Y400.0 Z0.0',
      'N06 G01 X100.0 Y100.0 Z0.0',
      'N07 T20',
      'N08 T02',
      // Contour 2: Cổ trổ / lỗ tyren bị hở biên (nằm trong chi tiết #1, 3 cạnh + cung bị hở 10 mm)
      'N09 G00 X150.0 Y150.0 Z0.0',
      'N10 T01',
      'N11 T10',
      'N12 G01 X220.0 Y150.0 Z0.0',
      'N13 G01 X220.0 Y220.0 Z0.0',
      'N14 G01 X150.0 Y220.0 Z0.0',
      'N15 G01 X150.0 Y160.0 Z0.0',
      'N16 T20',
      'N17 T02',
      // Contour 3: Đường cắt lạ (1 đoạn thẳng G01) nằm trong lòng chi tiết #1
      'N18 G00 X300.0 Y180.0 Z0.0',
      'N19 T01',
      'N20 T10',
      'N21 G01 X420.0 Y320.0 Z0.0',
      'N22 T20',
      'N23 T02',
      // Contour 4: Chi tiết kín #4 đè / giao cắt với chi tiết #1 (400..700 x 250..550)
      'N24 G00 X400.0 Y250.0 Z0.0',
      'N25 T01',
      'N26 T10',
      'N27 G01 X700.0 Y250.0 Z0.0',
      'N28 G01 X700.0 Y550.0 Z0.0',
      'N29 G01 X400.0 Y550.0 Z0.0',
      'N30 G01 X400.0 Y250.0 Z0.0',
      'N31 T20',
      'N32 T02',
      // Contour 5: Chi tiết không khép kín (hở 25 mm ở cạnh cuối)
      'N33 G00 X800.0 Y100.0 Z0.0',
      'N34 T01',
      'N35 T10',
      'N36 G01 X1050.0 Y100.0 Z0.0',
      'N37 G01 X1050.0 Y350.0 Z0.0',
      'N38 G01 X800.0 Y350.0 Z0.0',
      'N39 G01 X800.0 Y125.0 Z0.0',
      'N40 T20',
      'N41 T02',
      // Contour 6: Đường cắt đứt cuối tấm hợp lệ
      'N42 G00 X1200.0 Y0.0 Z0.0',
      'N43 T01',
      'N44 T10',
      'N45 G01 X1200.0 Y1200.0 Z0.0',
      'N46 T20',
      'N47 T02',
      'N48 M03',
    ].join('\r\n');

    const parsed = parseSeYoungCnc(faultyCnc);
    const report = validateSheet(parsed);

    expect(report.isValid).toBe(false);
    expect(report.hasCamductErrors).toBe(true);
    const codes = new Set(report.camductErrors.map((e) => e.code));
    expect(codes.has('OPEN_PART_CONTOUR')).toBe(true);
    expect(codes.has('OVERLAPPING_PARTS')).toBe(true);
    expect(codes.has('STRAY_CUT_INSIDE_PART')).toBe(true);
    expect(codes.has('OPEN_HOLE_CONTOUR')).toBe(true);
    expect(report.errorContourIds.length).toBeGreaterThanOrEqual(4);
  });

  it('Golden Test 290.CNC: cây lồng phôi chẵn-lẻ đa tầng bắt đúng 2 chi tiết Cấp 2 (#5, #8) nằm trong lỗ và 0 lỗi CAMduct', () => {
    const parsed = parseSeYoungCnc(loadFixture('290.CNC'));
    const report = validateSheet(parsed);

    expect(report.hasCamductErrors).toBe(false);
    expect(report.camductErrors).toHaveLength(0);
    // 6 chi tiết Cấp 0 + 2 chi tiết Cấp 2 (#5 trong lỗ #6, #8 trong lỗ #9) = 8 parts; 4 lỗ (#1, #3, #6, #9)
    expect(report.parts).toHaveLength(8);
    expect(report.holes).toHaveLength(4);
    expect(report.nestedParts).toHaveLength(2);
    expect(report.nestedParts.map((p) => p.id).sort((a, b) => a - b)).toEqual([5, 8]);
    for (const np of report.nestedParts) {
      expect(np.nestingLevel).toBe(2);
      expect(np.isNestedPart).toBe(true);
    }
  });

  it('Golden Test 292.CNC: 18 đường chia dấu ngã nằm ngang chạm biên 2 đầu <= 1 mm không báo lỗi CAMduct', () => {
    const parsed = parseSeYoungCnc(loadFixture('292.CNC'));
    const report = validateSheet(parsed);

    expect(report.hasCamductErrors).toBe(false);
    expect(report.camductErrors).toHaveLength(0);
    expect(report.parts).toHaveLength(49);
    expect(report.holes).toHaveLength(0);
    expect(report.dividers).toHaveLength(18);
    for (const d of report.dividers) {
      expect(d.role).toBe('internal_divider');
      expect(d.parentId).not.toBeNull();
    }
  });

  it('Golden Test 572.CNC: 54 đường chia dấu ngã cả ngang & dọc chạm biên 2 đầu <= 1 mm không báo lỗi CAMduct', () => {
    const parsed = parseSeYoungCnc(loadFixture('572.CNC'));
    const report = validateSheet(parsed);

    expect(report.hasCamductErrors).toBe(false);
    expect(report.camductErrors).toHaveLength(0);
    expect(report.parts).toHaveLength(27);
    expect(report.holes).toHaveLength(0);
    expect(report.dividers).toHaveLength(54);
  });

  it('Cây lồng 4 tầng (Cấp 0 -> 1 -> 2 -> 3) và ngoại lệ đường chia chéo chạm 2 đầu <= 1 mm vs đường lạ chạm 1 đầu', () => {
    const nested4Levels = [
      // Cấp 0 (part): 0..1000 x 0..1000
      'N00 G00 X10.0 Y10.0 Z0.0', 'N01 T01', 'N02 T10',
      'N03 G01 X1010.0 Y10.0 Z0.0', 'N04 G01 X1010.0 Y1010.0 Z0.0',
      'N05 G01 X10.0 Y1010.0 Z0.0', 'N06 G01 X10.0 Y10.0 Z0.0', 'N07 T20', 'N08 T02',
      // Cấp 1 (hole): 100..900 x 100..900
      'N09 G00 X100.0 Y100.0 Z0.0', 'N10 T01', 'N11 T10',
      'N12 G01 X900.0 Y100.0 Z0.0', 'N13 G01 X900.0 Y900.0 Z0.0',
      'N14 G01 X100.0 Y900.0 Z0.0', 'N15 G01 X100.0 Y100.0 Z0.0', 'N16 T20', 'N17 T02',
      // Cấp 2 (part lồng trong lỗ): 200..800 x 200..800
      'N18 G00 X200.0 Y200.0 Z0.0', 'N19 T01', 'N20 T10',
      'N21 G01 X800.0 Y200.0 Z0.0', 'N22 G01 X800.0 Y800.0 Z0.0',
      'N23 G01 X200.0 Y800.0 Z0.0', 'N24 G01 X200.0 Y200.0 Z0.0', 'N25 T20', 'N26 T02',
      // Cấp 3 (hole bên trong chi tiết Cấp 2): 350..450 x 350..450
      'N27 G00 X350.0 Y350.0 Z0.0', 'N28 T01', 'N29 T10',
      'N30 G01 X450.0 Y350.0 Z0.0', 'N31 G01 X450.0 Y450.0 Z0.0',
      'N32 G01 X350.0 Y450.0 Z0.0', 'N33 G01 X350.0 Y350.0 Z0.0', 'N34 T20', 'N35 T02',
      // Đường chia chéo hợp lệ trong chi tiết Cấp 2 (chạm biên 2 đầu cách 0.5 mm <= 1 mm)
      'N36 G00 X200.5 Y500.0 Z0.0', 'N37 T01', 'N38 T10',
      'N39 G01 X500.0 Y600.0 Z0.0', 'N40 G01 X799.5 Y700.0 Z0.0', 'N41 T20', 'N42 T02',
      // Đường cắt lạ chỉ chạm 1 đầu vào biên Cấp 2 (đầu kia cách biên 50 mm > 1 mm) -> PHẢI báo lỗi!
      'N43 G00 X200.2 Y260.0 Z0.0', 'N44 T01', 'N45 T10',
      'N46 G01 X550.0 Y260.0 Z0.0', 'N47 T20', 'N48 T02',
      'N49 M03',
    ].join('\r\n');

    const report = validateSheet(parseSeYoungCnc(nested4Levels));
    const byId = new Map(report.classifiedContours.map((c) => [c.id, c]));
    expect(byId.get(1)).toMatchObject({ role: 'part', nestingLevel: 0 });
    expect(byId.get(2)).toMatchObject({ role: 'hole', nestingLevel: 1, parentId: 1 });
    expect(byId.get(3)).toMatchObject({ role: 'part', nestingLevel: 2, parentId: 2, isNestedPart: true });
    expect(byId.get(4)).toMatchObject({ role: 'hole', nestingLevel: 3, parentId: 3 });
    expect(byId.get(5)).toMatchObject({ role: 'internal_divider', parentId: 3 });
    // Chỉ có đúng 1 lỗi STRAY_CUT_INSIDE_PART tại contour #6
    expect(report.camductErrors).toHaveLength(1);
    expect(report.camductErrors[0].code).toBe('STRAY_CUT_INSIDE_PART');
    expect(report.camductErrors[0].contourIds).toEqual([6]);
  });
});
