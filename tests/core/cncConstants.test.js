import { describe, expect, it } from 'vitest';
import { CNC_GUARDRAILS, formatSeYoungCoord } from '../../src/core/index.js';

describe('CNC_GUARDRAILS (Đợt 0 — Rào chắn bất biến)', () => {
  it('khóa đúng các hằng số kỹ thuật cốt lõi', () => {
    expect(CNC_GUARDRAILS.SEYOUNG_DECIMALS).toBe(1);
    expect(CNC_GUARDRAILS.MIN_REMNANT_GAP_MM).toBeGreaterThanOrEqual(4);
    expect(CNC_GUARDRAILS.REMNANT_MODES.map((m) => m.id)).toEqual([
      'off',
      'rect_only',
      'contour_extend',
      'smart',
    ]);
    expect(CNC_GUARDRAILS.REMNANT_DEFAULTS.MODE).toBe('smart');
    expect(CNC_GUARDRAILS.REMNANT_DEFAULTS.MIN_SHORT_EDGE_MM).toBe(100);
    expect(CNC_GUARDRAILS.REMNANT_DEFAULTS.MIN_LONG_EDGE_MM).toBe(500);
    expect(CNC_GUARDRAILS.REMNANT_DEFAULTS.HEAVY_POCKET_MIN_AREA_MM2).toBe(150000);
    expect(CNC_GUARDRAILS.REMNANT_DEFAULTS.TOP_FRAME_PITCH_DEFAULT_MM).toBeUndefined();
    expect(CNC_GUARDRAILS.REMNANT_DEFAULTS.MIN_RELIEF_CORRIDOR_WIDTH_MM).toBe(30);
    expect(CNC_GUARDRAILS.REMNANT_DEFAULTS.RELIEF_SIDE_WALL_MIN_CLEARANCE_MM).toBe(10);
    expect(CNC_GUARDRAILS.REMNANT_DEFAULTS.RELIEF_PARALLEL_WALL_MIN_CLEARANCE_MM).toBe(20);
    expect(CNC_GUARDRAILS.REMNANT_DEFAULTS.RELIEF_AREA_BALANCE_MIN_RATIO).toBe(0.35);
    expect(CNC_GUARDRAILS.REMNANT_DEFAULTS.RELIEF_AREA_BALANCE_MAX_RATIO).toBe(0.65);
    expect(CNC_GUARDRAILS.REMNANT_DEFAULTS.STEPPED_EXTEND_CLEARANCE_MM).toBe(4.1);
    expect(CNC_GUARDRAILS.REMNANT_DEFAULTS.STEPPED_EXTEND_MIN_LENGTH_MM).toBe(400);
    expect(CNC_GUARDRAILS.REMNANT_DEFAULTS.STEPPED_EXTEND_MIN_DEPTH_MM).toBe(35);
    expect(CNC_GUARDRAILS.REMNANT_DEFAULTS.STEPPED_EXTEND_MIN_GAIN_MM2).toBe(40000);
    expect(CNC_GUARDRAILS.REMNANT_DEFAULTS.TOP_STRIP_OPEN_RADIUS_MM).toBe(25);
    expect(CNC_GUARDRAILS.REMNANT_DEFAULTS.TOP_STRIP_MAX_CHUNK_MM).toBe(1800);
    expect(CNC_GUARDRAILS.REMNANT_DEFAULTS.TOP_STRIP_GAP_AVOID_MM).toBe(30);
    expect(CNC_GUARDRAILS.REMNANT_DEFAULTS.TOP_STRIP_MAJORITY_COL_RATIO).toBe(0.7);
    expect(CNC_GUARDRAILS.CUT_MODES).toHaveLength(1);
    expect(CNC_GUARDRAILS.CUT_MODES[0].id).toBe('optimal');
    expect(CNC_GUARDRAILS.HOLE_CUT_MODES.map((m) => m.id)).toEqual(['before', 'after']);
    expect(CNC_GUARDRAILS.HOLE_CUT_DEFAULTS.MODE).toBe('before');
    expect(CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.REMNANT_CLEARANCE_MM).toBe(1);
    expect(CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.SKELETON_BRIDGE_MAX_DISTANCE_MM).toBe(300);
    expect(CNC_GUARDRAILS.AUTO_PILOT_DEFAULTS.PIERCE_WEIGHT_MM).toBe(120);
    expect(CNC_GUARDRAILS.AUTO_PILOT_DEFAULTS.UNSAFE_MIN_EXTRA_GAIN_PCT).toBe(3);
    expect(CNC_GUARDRAILS.SPLIT_HALF_MIN_SAVING_PER_PIERCE_MM).toBe(150);
  });

  it('định dạng tọa độ chuẩn SeYoung đúng 1 chữ số thập phân', () => {
    expect(formatSeYoungCoord(120)).toBe('120.0');
    expect(formatSeYoungCoord(45.26)).toBe('45.3');
    expect(formatSeYoungCoord(-0.04)).toBe('0.0');
  });

  it('báo lỗi khi tọa độ không phải số hữu hạn', () => {
    expect(() => formatSeYoungCoord(Number.NaN)).toThrow(TypeError);
    expect(() => formatSeYoungCoord(Number.POSITIVE_INFINITY)).toThrow(TypeError);
  });
});
