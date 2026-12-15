import { useEffect, useState } from 'react';
import { CNC_GUARDRAILS } from '../core/index.js';
import { DEFAULT_WORKSHOP_SETTINGS, sanitizeWorkshopSettings } from '../services/settingsService.js';

export function WorkshopSettingsModal({ isOpen, settings, onSave, onClose }) {
  const [draft, setDraft] = useState(settings);

  useEffect(() => {
    if (isOpen) {
      setDraft(settings);
    }
  }, [isOpen, settings]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const updateNum = (key) => (e) => {
    const val = Number.parseFloat(e.target.value);
    setDraft((prev) => ({
      ...prev,
      [key]: Number.isFinite(val) ? val : prev[key],
    }));
  };

  const handleSubmit = (e) => {
    e.preventDefault();
    onSave(sanitizeWorkshopSettings(draft));
    onClose();
  };

  const handleResetDefaults = () => {
    setDraft({ ...DEFAULT_WORKSHOP_SETTINGS });
  };

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="workshop-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Cài đặt xưởng"
      >
        <div className="workshop-modal-header">
          <div>
            <h2>Cài đặt xưởng</h2>
            <p className="modal-subtitle">
              Lưu tự động trên trình duyệt — áp dụng chung cho kiểm định khổ tôn, tôn thừa &amp; băm xương và Gap giữ phôi
            </p>
          </div>
          <button
            type="button"
            className="btn-icon-remove"
            aria-label="Đóng Cài đặt xưởng"
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <form onSubmit={handleSubmit} className="workshop-modal-form">
          <div className="workshop-modal-body">
            {/* Nhóm 1: Khổ tôn & Đường cắt đứt cuối tấm */}
            <fieldset className="modal-group">
              <legend>1. Khổ tôn &amp; Đường cắt đứt cuối tấm (luôn cắt trọn vẹn)</legend>
              <div className="modal-grid-2">
                <div className="param-field">
                  <label htmlFor="ws-max-y">Khổ tôn chuẩn trục Y (mm)</label>
                  <input
                    id="ws-max-y"
                    type="number"
                    step="1"
                    min="100"
                    max="3000"
                    value={draft.maxY}
                    onChange={updateNum('maxY')}
                  />
                </div>
                <div className="param-field">
                  <label htmlFor="ws-actual-w">
                    Khổ tôn thực tế (mm) <span className="hint-inline">1203–1206</span>
                  </label>
                  <input
                    id="ws-actual-w"
                    type="number"
                    step="0.5"
                    min="100"
                    max="3050"
                    value={draft.actualSheetWidthMm}
                    onChange={updateNum('actualSheetWidthMm')}
                  />
                </div>
                <div className="param-field">
                  <label htmlFor="ws-edge-seek">Lùi mép căn tấm trục Y (mm)</label>
                  <input
                    id="ws-edge-seek"
                    type="number"
                    step="0.5"
                    min="0"
                    max="30"
                    value={draft.edgeSeekOffsetY}
                    onChange={updateNum('edgeSeekOffsetY')}
                  />
                </div>
                <div className="param-field">
                  <label htmlFor="ws-overcut">Cắt lố mỗi đầu (mm)</label>
                  <input
                    id="ws-overcut"
                    type="number"
                    step="0.5"
                    min="0"
                    max="20"
                    value={draft.overcutMm}
                    onChange={updateNum('overcutMm')}
                  />
                </div>
              </div>
              <label className="toggle-field" htmlFor="ws-clamp-y">
                <input
                  id="ws-clamp-y"
                  type="checkbox"
                  checked={draft.clampYToZero}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, clampYToZero: e.target.checked }))
                  }
                />
                <span>Khóa tọa độ Y ≥ 0 (tránh vượt giới hạn hành trình âm)</span>
              </label>
            </fieldset>

            {/* Nhóm 2: Tôn thừa & Băm xương 2 tầng */}
            <fieldset className="modal-group">
              <legend>2. Tôn thừa &amp; Băm xương 2 tầng</legend>
              <div className="modal-grid-2">
                <div className="param-field">
                  <label htmlFor="ws-rem-y">Ngưỡng giữ tôn thừa tối thiểu Y (mm)</label>
                  <input
                    id="ws-rem-y"
                    type="number"
                    step="10"
                    min="40"
                    max="1200"
                    value={draft.remnantMinYMm}
                    onChange={updateNum('remnantMinYMm')}
                  />
                </div>
                <div className="param-field">
                  <label htmlFor="ws-rem-x">Ngưỡng giữ tôn thừa tối thiểu X (mm)</label>
                  <input
                    id="ws-rem-x"
                    type="number"
                    step="50"
                    min="100"
                    max="3000"
                    value={draft.remnantMinXMm}
                    onChange={updateNum('remnantMinXMm')}
                  />
                </div>
                <div className="param-field">
                  <label htmlFor="ws-rem-clr">
                    Khe an toàn tôn thừa (≥ {CNC_GUARDRAILS.MIN_REMNANT_GAP_MM} mm)
                  </label>
                  <input
                    id="ws-rem-clr"
                    type="number"
                    step="0.5"
                    min={CNC_GUARDRAILS.MIN_REMNANT_GAP_MM}
                    max="50"
                    value={draft.remnantClearanceMm}
                    onChange={updateNum('remnantClearanceMm')}
                  />
                </div>
                <div className="param-field">
                  <label htmlFor="ws-chop-step">Bước băm xương tiêu chuẩn (mm)</label>
                  <input
                    id="ws-chop-step"
                    type="number"
                    step="50"
                    min="100"
                    max="1500"
                    value={draft.skeletonChopStepMm}
                    onChange={updateNum('skeletonChopStepMm')}
                  />
                </div>
                <div className="param-field">
                  <label htmlFor="ws-max-seg">Chiều dài chia đoạn tối đa (mm)</label>
                  <input
                    id="ws-max-seg"
                    type="number"
                    step="100"
                    min="300"
                    max="6000"
                    value={draft.remnantMaxSegmentLengthMm}
                    onChange={updateNum('remnantMaxSegmentLengthMm')}
                  />
                </div>
              </div>
              <p className="field-note">
                Vùng dư nhỏ hơn ngưỡng Y/X hoặc không vuông sẽ tự động được băm xương từ sát mép chi tiết ra đúng khung biên tôn thực tế.
              </p>
            </fieldset>

            {/* Nhóm 3: Gap giữ phôi & Cắt nối cầu */}
            <fieldset className="modal-group">
              <legend>3. Điều kiện Gap giữ phôi &amp; Cắt nối cầu</legend>
              <div className="modal-grid-2">
                <div className="param-field">
                  <label htmlFor="ws-gap-mm">Độ rộng Gap giữ phôi (0.5–1.0 mm)</label>
                  <input
                    id="ws-gap-mm"
                    type="number"
                    step="0.1"
                    min="0.5"
                    max="1.0"
                    value={draft.microJointMm}
                    onChange={updateNum('microJointMm')}
                  />
                </div>
                <div className="param-field">
                  <label htmlFor="ws-bridge-dist">Khoảng cách tối đa Cắt nối cầu (mm)</label>
                  <input
                    id="ws-bridge-dist"
                    type="number"
                    step="1"
                    min="2"
                    max="100"
                    value={draft.bridgeMaxDistanceMm}
                    onChange={updateNum('bridgeMaxDistanceMm')}
                  />
                </div>
                <div className="param-field">
                  <label htmlFor="ws-small-x">Tự bật Gap khi cạnh X ≤ (mm)</label>
                  <input
                    id="ws-small-x"
                    type="number"
                    step="5"
                    min="0"
                    max="600"
                    value={draft.smallPartMaxXMm}
                    onChange={updateNum('smallPartMaxXMm')}
                  />
                </div>
                <div className="param-field">
                  <label htmlFor="ws-small-both">Hoặc cả 2 chiều X &amp; Y ≤ (mm)</label>
                  <input
                    id="ws-small-both"
                    type="number"
                    step="10"
                    min="0"
                    max="600"
                    value={draft.smallPartBothLtMm}
                    onChange={updateNum('smallPartBothLtMm')}
                  />
                </div>
                <div className="param-field">
                  <label htmlFor="ws-split-saving">
                    Ngưỡng tiết kiệm xẻ nửa (mm / điểm bắt đầu thêm)
                  </label>
                  <input
                    id="ws-split-saving"
                    type="number"
                    step="10"
                    min="0"
                    max="1000"
                    value={draft.splitHalfMinSavingPerPierceMm}
                    onChange={updateNum('splitHalfMinSavingPerPierceMm')}
                  />
                </div>
              </div>
            </fieldset>
          </div>

          <div className="workshop-modal-footer">
            <button
              type="button"
              className="btn-ghost"
              onClick={handleResetDefaults}
            >
              Khôi phục mặc định xưởng
            </button>
            <div className="modal-footer-right">
              <button type="button" className="btn-secondary" onClick={onClose}>
                Hủy
              </button>
              <button type="submit" className="btn-primary">
                Lưu cài đặt xưởng
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
