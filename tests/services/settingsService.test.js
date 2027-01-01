import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WORKSHOP_SETTINGS,
  sanitizeWorkshopSettings,
} from '../../src/services/settingsService.js';

describe('settingsService — Cài đặt xưởng tập trung (Lát 3C-4)', () => {
  it('khóa đúng giá trị mặc định xưởng (cạnh ngắn 100, cạnh dài 500, khe >= 4 mm, bỏ nhịp khung trên, tầm với cầu chẻ xương 300 mm, khóa X/Y >= 0, Gap X<=50 / X&Y<=200, ngưỡng tắt AT 3%)', () => {
    expect(DEFAULT_WORKSHOP_SETTINGS.maxY).toBe(1200);
    expect(DEFAULT_WORKSHOP_SETTINGS.actualSheetWidthMm).toBe(1205);
    expect(DEFAULT_WORKSHOP_SETTINGS.edgeSeekOffsetY).toBe(2);
    expect(DEFAULT_WORKSHOP_SETTINGS.edgeSeekOffsetX).toBe(2);
    expect(DEFAULT_WORKSHOP_SETTINGS.clampYToZero).toBe(true);
    expect(DEFAULT_WORKSHOP_SETTINGS.clampXToZero).toBe(true);
    expect(DEFAULT_WORKSHOP_SETTINGS.remnantMinShortMm).toBe(100);
    expect(DEFAULT_WORKSHOP_SETTINGS.remnantMinLongMm).toBe(500);
    expect(DEFAULT_WORKSHOP_SETTINGS.remnantClearanceMm).toBe(4);
    expect(DEFAULT_WORKSHOP_SETTINGS.topFramePitchMm).toBeUndefined();
    expect(DEFAULT_WORKSHOP_SETTINGS.skeletonBridgeMaxDistanceMm).toBe(300);
    expect(DEFAULT_WORKSHOP_SETTINGS.smallPartMaxXMm).toBe(50);
    expect(DEFAULT_WORKSHOP_SETTINGS.smallPartBothLtMm).toBe(200);
    expect(DEFAULT_WORKSHOP_SETTINGS.splitHalfMinSavingPerPierceMm).toBe(150);
    expect(DEFAULT_WORKSHOP_SETTINGS.autoPilotUnsafeMinGainPct).toBe(3);
    expect(DEFAULT_WORKSHOP_SETTINGS.edit2DNudgeStepMm).toBe(1);

    // Khóa an toàn khe >= 4 mm, tầm với cầu chẻ xương trong [25, 600], ngưỡng tắt AT trong [0, 30], bước đẩy 2D trong [0.1, 50]
    const sanitized = sanitizeWorkshopSettings({
      remnantClearanceMm: 1.2,
      remnantMinYMm: 120,
      remnantMinXMm: 600,
      skeletonBridgeMaxDistanceMm: 950,
      edgeSeekOffsetX: 3.5,
      clampXToZero: false,
      splitHalfMinSavingPerPierceMm: 220,
      autoPilotUnsafeMinGainPct: 4.5,
      edit2DNudgeStepMm: 2.5,
    });
    expect(sanitized.remnantClearanceMm).toBe(4);
    expect(sanitized.remnantMinShortMm).toBe(120);
    expect(sanitized.remnantMinLongMm).toBe(600);
    expect(sanitized.topFramePitchMm).toBeUndefined();
    expect(sanitized.skeletonBridgeMaxDistanceMm).toBe(600);
    expect(sanitized.edgeSeekOffsetX).toBe(3.5);
    expect(sanitized.clampXToZero).toBe(false);
    expect(sanitized.splitHalfMinSavingPerPierceMm).toBe(220);
    expect(sanitized.autoPilotUnsafeMinGainPct).toBe(4.5);
    expect(sanitized.edit2DNudgeStepMm).toBe(2.5);

    const sanitizedLow = sanitizeWorkshopSettings({
      skeletonBridgeMaxDistanceMm: 10,
      autoPilotUnsafeMinGainPct: -5,
      edit2DNudgeStepMm: 0.01,
    });
    expect(sanitizedLow.skeletonBridgeMaxDistanceMm).toBe(25);
    expect(sanitizedLow.autoPilotUnsafeMinGainPct).toBe(0);
    expect(sanitizedLow.edit2DNudgeStepMm).toBe(0.1);

    const sanitizedHighUnsafe = sanitizeWorkshopSettings({
      autoPilotUnsafeMinGainPct: 99,
      edit2DNudgeStepMm: 120,
    });
    expect(sanitizedHighUnsafe.autoPilotUnsafeMinGainPct).toBe(30);
    expect(sanitizedHighUnsafe.edit2DNudgeStepMm).toBe(50);
  });
});
