import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WORKSHOP_SETTINGS,
  sanitizeWorkshopSettings,
} from '../../src/services/settingsService.js';

describe('settingsService — Cài đặt xưởng tập trung (Lát 3C-3)', () => {
  it('khóa đúng giá trị mặc định xưởng (cạnh ngắn 100, cạnh dài 500, khe >= 4 mm, khung trên 1500 mm, khóa X/Y >= 0, Gap X<=50 / X&Y<=200, ngưỡng tắt AT 3%)', () => {
    expect(DEFAULT_WORKSHOP_SETTINGS.maxY).toBe(1200);
    expect(DEFAULT_WORKSHOP_SETTINGS.actualSheetWidthMm).toBe(1205);
    expect(DEFAULT_WORKSHOP_SETTINGS.edgeSeekOffsetY).toBe(2);
    expect(DEFAULT_WORKSHOP_SETTINGS.edgeSeekOffsetX).toBe(2);
    expect(DEFAULT_WORKSHOP_SETTINGS.clampYToZero).toBe(true);
    expect(DEFAULT_WORKSHOP_SETTINGS.clampXToZero).toBe(true);
    expect(DEFAULT_WORKSHOP_SETTINGS.remnantMinShortMm).toBe(100);
    expect(DEFAULT_WORKSHOP_SETTINGS.remnantMinLongMm).toBe(500);
    expect(DEFAULT_WORKSHOP_SETTINGS.remnantClearanceMm).toBe(4);
    expect(DEFAULT_WORKSHOP_SETTINGS.topFramePitchMm).toBe(1500);
    expect(DEFAULT_WORKSHOP_SETTINGS.smallPartMaxXMm).toBe(50);
    expect(DEFAULT_WORKSHOP_SETTINGS.smallPartBothLtMm).toBe(200);
    expect(DEFAULT_WORKSHOP_SETTINGS.splitHalfMinSavingPerPierceMm).toBe(150);
    expect(DEFAULT_WORKSHOP_SETTINGS.autoPilotUnsafeMinGainPct).toBe(3);

    // Khóa an toàn khe >= 4 mm, nhịp khung trên trong [1200, 1500], ngưỡng tắt AT trong [0, 30]
    const sanitized = sanitizeWorkshopSettings({
      remnantClearanceMm: 1.2,
      remnantMinYMm: 120,
      remnantMinXMm: 600,
      topFramePitchMm: 2000,
      edgeSeekOffsetX: 3.5,
      clampXToZero: false,
      splitHalfMinSavingPerPierceMm: 220,
      autoPilotUnsafeMinGainPct: 4.5,
    });
    expect(sanitized.remnantClearanceMm).toBe(4);
    expect(sanitized.remnantMinShortMm).toBe(120);
    expect(sanitized.remnantMinLongMm).toBe(600);
    expect(sanitized.topFramePitchMm).toBe(1500);
    expect(sanitized.edgeSeekOffsetX).toBe(3.5);
    expect(sanitized.clampXToZero).toBe(false);
    expect(sanitized.splitHalfMinSavingPerPierceMm).toBe(220);
    expect(sanitized.autoPilotUnsafeMinGainPct).toBe(4.5);

    const sanitizedLowPitch = sanitizeWorkshopSettings({
      topFramePitchMm: 900,
      autoPilotUnsafeMinGainPct: -5,
    });
    expect(sanitizedLowPitch.topFramePitchMm).toBe(1200);
    expect(sanitizedLowPitch.autoPilotUnsafeMinGainPct).toBe(0);

    const sanitizedHighUnsafe = sanitizeWorkshopSettings({
      autoPilotUnsafeMinGainPct: 99,
    });
    expect(sanitizedHighUnsafe.autoPilotUnsafeMinGainPct).toBe(30);
  });
});
