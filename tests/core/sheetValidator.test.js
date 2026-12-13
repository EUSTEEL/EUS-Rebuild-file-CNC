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
    expect(report.parts).toHaveLength(49);
    expect(report.holes).toHaveLength(0);
    expect(report.ripCut).not.toBeNull();
    expect(report.ripCut.contour.startPoint.x).toBeCloseTo(5996.7, 1);
    expect(report.bounds.maxX).toBeCloseTo(5996.7, 1);
    expect(report.bounds.maxY).toBeCloseTo(1200.0, 1);
  });
});
