import { useEffect, useState } from 'react';
import { CNC_GUARDRAILS } from '../core/index.js';
import { DEFAULT_WORKSHOP_SETTINGS, sanitizeWorkshopSettings } from '../services/settingsService.js';
import { BACKUP_ROOT_DIR_NAME, isBackupRootDirName } from '../services/fileService.js';

export function WorkshopSettingsModal({
  isOpen,
  settings,
  onSave,
  onClose,
  supportsDirectoryAccess = false,
  cncRootName = '',
  cncRootNeedsReconnect = false,
  onPickCncRootDirectory,
  onClearCncRootDirectory,
  backupRootName = '',
  backupRootNeedsReconnect = false,
  onPickBackupRootDirectory,
  onClearBackupRootDirectory,
  onReconnectDirectories,
  isReconnectingDirs = false,
}) {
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
              Lưu tự động trên trình duyệt — áp dụng chung cho khổ tôn, tôn thừa &amp; bảo toàn khung chữ L và Gap giữ phôi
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
            {/* Nhóm 1: Khổ tôn, Căn tấm & Đường cắt đứt cuối tấm */}
            <fieldset className="modal-group">
              <legend>1. Khổ tôn, Căn tấm &amp; Đường cắt đứt cuối tấm (luôn cắt trọn vẹn)</legend>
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
                  <label htmlFor="ws-edge-seek-x">Lùi mép căn tấm trục X (mm)</label>
                  <input
                    id="ws-edge-seek-x"
                    type="number"
                    step="0.5"
                    min="0"
                    max="30"
                    value={draft.edgeSeekOffsetX}
                    onChange={updateNum('edgeSeekOffsetX')}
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
              <label className="toggle-field" htmlFor="ws-clamp-x">
                <input
                  id="ws-clamp-x"
                  type="checkbox"
                  checked={draft.clampXToZero}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, clampXToZero: e.target.checked }))
                  }
                />
                <span>Khóa tọa độ X ≥ 0 (tắt để cho phép cắt lố mép đầu tấm X &lt; 0)</span>
              </label>
            </fieldset>

            {/* Nhóm 2: Tôn thừa & Bảo toàn Khung chữ L */}
            <fieldset className="modal-group">
              <legend>2. Tôn thừa &amp; Bảo toàn Khung chữ L</legend>
              <div className="modal-grid-2">
                <div className="param-field">
                  <label htmlFor="ws-rem-short">Ngưỡng cạnh ngắn tối thiểu (mm)</label>
                  <input
                    id="ws-rem-short"
                    type="number"
                    step="10"
                    min="40"
                    max="1200"
                    value={draft.remnantMinShortMm}
                    onChange={updateNum('remnantMinShortMm')}
                  />
                </div>
                <div className="param-field">
                  <label htmlFor="ws-rem-long">Ngưỡng cạnh dài tối thiểu (mm)</label>
                  <input
                    id="ws-rem-long"
                    type="number"
                    step="50"
                    min="100"
                    max="3000"
                    value={draft.remnantMinLongMm}
                    onChange={updateNum('remnantMinLongMm')}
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
                Tự giữ tôn thừa đạt ngưỡng Cạnh ngắn × Cạnh dài (chữ nhật, bám biên hình thang/chéo sạch, lỗ trống hoàn toàn 0 mm cắt); mảng đặc nặng ≥ 0.15 m² ưu tiên Cầu nối kiêm chẻ xương hoặc xẻ bảo toàn khung chữ L (giữ liền viền Trái &amp; Dưới, chặn xẻ khe hẹp &lt; 30 mm).
              </p>
            </fieldset>

            {/* Nhóm 3: Tự động tối ưu, Gap giữ phôi & Cắt nối cầu */}
            <fieldset className="modal-group">
              <legend>3. Tự động tối ưu, Gap giữ phôi &amp; Cắt nối cầu</legend>
              <div className="modal-grid-2">
                <div className="param-field">
                  <label htmlFor="ws-autopilot-unsafe">
                    Ngưỡng giảm thêm để tự tắt Cắt An Toàn (%)
                  </label>
                  <input
                    id="ws-autopilot-unsafe"
                    type="number"
                    step="0.5"
                    min="0"
                    max="30"
                    value={draft.autoPilotUnsafeMinGainPct}
                    onChange={updateNum('autoPilotUnsafeMinGainPct')}
                  />
                </div>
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
                  <label htmlFor="ws-skeleton-bridge-dist">
                    Tầm với Cầu nối kiêm chẻ xương (mm) <span className="hint-inline">25–600</span>
                  </label>
                  <input
                    id="ws-skeleton-bridge-dist"
                    type="number"
                    step="10"
                    min={CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.SKELETON_BRIDGE_MIN_MM}
                    max={CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.SKELETON_BRIDGE_MAX_LIMIT_MM}
                    value={draft.skeletonBridgeMaxDistanceMm}
                    onChange={updateNum('skeletonBridgeMaxDistanceMm')}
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
              <p className="field-note">
                Khi nạp tệp, phần mềm tự đánh giá đủ 8 tổ hợp cắt sau khi ghép tôn thừa cuốn chiếu và chỉ tự bỏ tích Cắt An Toàn nếu tổng quãng đường giảm thêm từ ngưỡng % trên trở lên.
              </p>
            </fieldset>

            {supportsDirectoryAccess ? (
              <fieldset className="modal-group">
                <legend>4. Thư mục gốc CNC và sao lưu bản gốc</legend>

                <div className="backup-dir-setting-row">
                  <div className="backup-dir-status">
                    <span className="backup-dir-label">Thư mục gốc CNC</span>
                    {cncRootName ? (
                      <>
                        <span>
                          Đã chọn: <strong>{cncRootName}</strong>
                          {cncRootNeedsReconnect ? (
                            <span className="dir-perm-pill">Cần kết nối lại</span>
                          ) : null}
                        </span>
                        <span className="field-note">
                          Liệt kê toàn bộ thư mục con lệnh sản xuất bên trong (tự bỏ qua {BACKUP_ROOT_DIR_NAME}) để bấm 1 chạm mở thẳng không hiện hộp thoại Windows.
                        </span>
                      </>
                    ) : (
                      <span className="field-note">
                        Chưa chọn thư mục cha chứa các thư mục lệnh sản xuất trên máy tính hoặc Google Drive.
                      </span>
                    )}
                  </div>
                  <div className="backup-dir-actions">
                    <button
                      type="button"
                      className="btn-secondary btn-sm"
                      onClick={onPickCncRootDirectory}
                    >
                      {cncRootName ? 'Đổi thư mục gốc CNC' : 'Chọn thư mục gốc CNC'}
                    </button>
                    {cncRootName ? (
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        onClick={onClearCncRootDirectory}
                      >
                        Xóa
                      </button>
                    ) : null}
                  </div>
                </div>

                <div className="backup-dir-setting-row backup-dir-setting-divider">
                  <div className="backup-dir-status">
                    <span className="backup-dir-label">Thư mục lưu bản gốc ngoài</span>
                    {backupRootName ? (
                      <>
                        <span>
                          Đã chọn: <strong>{backupRootName}</strong>
                          {backupRootNeedsReconnect ? (
                            <span className="dir-perm-pill">Cần kết nối lại</span>
                          ) : null}
                        </span>
                        <span className="field-note">
                          {isBackupRootDirName(backupRootName)
                            ? `Dùng trực tiếp thư mục ${BACKUP_ROOT_DIR_NAME} (không lồng đôi).`
                            : `Tự tạo thư mục con ${BACKUP_ROOT_DIR_NAME} bên trong "${backupRootName}".`}
                        </span>
                      </>
                    ) : (
                      <span className="field-note">
                        Chưa chọn vị trí lưu bản gốc ngoài (phần mềm sẽ tự hỏi ở lần lưu đè đầu tiên).
                      </span>
                    )}
                  </div>
                  <div className="backup-dir-actions">
                    <button
                      type="button"
                      className="btn-secondary btn-sm"
                      onClick={onPickBackupRootDirectory}
                    >
                      {backupRootName ? 'Đổi nơi sao lưu' : 'Chọn nơi sao lưu'}
                    </button>
                    {backupRootName ? (
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        onClick={onClearBackupRootDirectory}
                      >
                        Xóa
                      </button>
                    ) : null}
                  </div>
                </div>

                {(cncRootNeedsReconnect || backupRootNeedsReconnect) && onReconnectDirectories ? (
                  <div className="backup-dir-setting-row backup-dir-setting-divider">
                    <span className="field-note">
                      Phiên làm việc mới cần xác nhận lại quyền đọc ghi 1 lần duy nhất cho các thư mục đã nhớ.
                    </span>
                    <button
                      type="button"
                      className="btn-dir-reconnect btn-sm"
                      disabled={isReconnectingDirs}
                      onClick={onReconnectDirectories}
                    >
                      {isReconnectingDirs ? 'Đang kết nối lại...' : 'Kết nối lại thư mục CNC'}
                    </button>
                  </div>
                ) : null}

                <p className="field-note">
                  Mỗi khi bấm Lưu đè thư mục, bản gốc chưa tối ưu được di chuyển nguyên tên sang{' '}
                  <code>{BACKUP_ROOT_DIR_NAME}/&lt;TênThưMục&gt;_Backup</code> và tệp thành phẩm lưu dưới tên{' '}
                  <code>*_Rebuild.CNC</code> (giữ sạch 100% thư mục cắt CNC, không được chọn trùng hoặc nằm trong thư mục cắt).
                </p>
              </fieldset>
            ) : null}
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
