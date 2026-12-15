import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WORKSHOP_SETTINGS,
  sanitizeWorkshopSettings,
} from '../../src/services/settingsService.js';

describe('settingsService — Cài đặt xưởng tập trung', () => {
  it('khóa đúng giá trị mặc định xưởng (ngưỡng Y=100, X=500, khe >= 4 mm, băm 500 mm, Gap X<=50 / X&Y<200)', () => {
    expect(DEFAULT_WORKSHOP_SETTINGS.maxY).toBe(1200);
    expect(DEFAULT_WORKSHOP_SETTINGS.actualSheetWidthMm).toBe(1205);
    expect(DEFAULT_WORKSHOP_SETTINGS.edgeSeekOffsetY).toBe(2);
    expect(DEFAULT_WORKSHOP_SETTINGS.remnantMinYMm).toBe(100);
    expect(DEFAULT_WORKSHOP_SETTINGS.remnantMinXMm).toBe(500);
    expect(DEFAULT_WORKSHOP_SETTINGS.remnantClearanceMm).toBe(4);
    expect(DEFAULT_WORKSHOP_SETTINGS.skeletonChopStepMm).toBe(500);
    expect(DEFAULT_WORKSHOP_SETTINGS.smallPartMaxXMm).toBe(50);
    expect(DEFAULT_WORKSHOP_SETTINGS.smallPartBothLtMm).toBe(200);
    expect(DEFAULT_WORKSHOP_SETTINGS.splitHalfMinSavingPerPierceMm).toBe(150);

    // Nếu người dùng nhập khe < 4 mm thì tự khóa về >= 4 mm
    const sanitized = sanitizeWorkshopSettings({
      remnantClearanceMm: 1.2,
      remnantMinYMm: 120,
      remnantMinXMm: 600,
      splitHalfMinSavingPerPierceMm: 220,
    });
    expect(sanitized.remnantClearanceMm).toBe(4);
    expect(sanitized.remnantMinYMm).toBe(120);
    expect(sanitized.remnantMinXMm).toBe(600);
    expect(sanitized.splitHalfMinSavingPerPierceMm).toBe(220);
  });
});
