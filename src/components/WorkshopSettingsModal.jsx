import { useEffect, useState } from 'react';
import { CNC_GUARDRAILS } from '../core/index.js';
import { DEFAULT_WORKSHOP_SETTINGS, sanitizeWorkshopSettings } from '../services/settingsService.js';
import { BACKUP_ROOT_DIR_NAME, isBackupRootDirName } from '../services/fileService.js';
import { IconClose, IconFolder, IconWarning } from './UiIcons.jsx';

const SETTINGS_TABS = [
  { id: 'sheet', label: 'Khổ tôn và cắt đứt' },
  { id: 'remnant', label: 'Tôn thừa và khung chữ L' },
  { id: 'optimize', label: 'Tối ưu và Gap giữ phôi' },
  { id: 'folders', label: 'Thư mục và sao lưu' },
];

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
  const [activeTab, setActiveTab] = useState('sheet');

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

  const visibleTabs = supportsDirectoryAccess
    ? SETTINGS_TABS
    : SETTINGS_TABS.filter((t) => t.id !== 'folders');

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="workshop-modal workshop-modal-tabbed"
        role="dialog"
        aria-modal="true"
        aria-label="Cài đặt xưởng"
      >
        <div className="workshop-modal-header">
          <div>
            <h2>Cài đặt xưởng</h2>
            <p className="modal-subtitle">
              Lưu tự động trên trình duyệt, áp dụng chung cho mọi tấm khi nạp mới
            </p>
          </div>
          <button
            type="button"
            className="btn-icon-remove"
            aria-label="Đóng Cài đặt xưởng"
            onClick={onClose}
          >
            <IconClose className="ui-icon-sm" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="workshop-modal-form">
          <div className="workshop-modal-split">
            <nav className="modal-sidebar" aria-label="Danh mục cài đặt xưởng">
              {visibleTabs.map((tab, idx) => {
                const isSelected = activeTab === tab.id;
                const hasWarn =
                  tab.id === 'folders' && (cncRootNeedsReconnect || backupRootNeedsReconnect);
                return (
                  <button
                    key={tab.id}
                    type="button"
                    className={`modal-nav-item ${isSelected ? 'modal-nav-item-active' : ''}`}
                    onClick={() => setActiveTab(tab.id)}
                  >
                    <span className="modal-nav-num mono">{idx + 1}</span>
                    <span className="modal-nav-text">{tab.label}</span>
                    {hasWarn && <i className="header-dot-warn" aria-hidden="true" />}
                  </button>
                );
              })}
            </nav>

            <div className="workshop-modal-content">
              {activeTab === 'sheet' && (
                <div className="modal-pane">
                  <h3 className="modal-pane-title">Khổ tôn, căn tấm và đường cắt đứt cuối tấm</h3>
                  <div className="modal-grid-2">
                    <div className="param-field">
                      <label htmlFor="ws-max-y">Khổ tôn chuẩn trục Y</label>
                      <div className="input-unit-wrap">
                        <input
                          id="ws-max-y"
                          type="number"
                          step="1"
                          min="100"
                          max="3000"
                          value={draft.maxY}
                          onChange={updateNum('maxY')}
                        />
                        <span className="input-unit">mm</span>
                      </div>
                    </div>

                    <div className="param-field">
                      <label htmlFor="ws-actual-w">Khổ tôn thực tế (1203 đến 1206)</label>
                      <div className="input-unit-wrap">
                        <input
                          id="ws-actual-w"
                          type="number"
                          step="0.5"
                          min="100"
                          max="3050"
                          value={draft.actualSheetWidthMm}
                          onChange={updateNum('actualSheetWidthMm')}
                        />
                        <span className="input-unit">mm</span>
                      </div>
                    </div>

                    <div className="param-field">
                      <label htmlFor="ws-edge-seek">Lùi mép căn tấm trục Y</label>
                      <div className="input-unit-wrap">
                        <input
                          id="ws-edge-seek"
                          type="number"
                          step="0.5"
                          min="0"
                          max="30"
                          value={draft.edgeSeekOffsetY}
                          onChange={updateNum('edgeSeekOffsetY')}
                        />
                        <span className="input-unit">mm</span>
                      </div>
                    </div>

                    <div className="param-field">
                      <label htmlFor="ws-edge-seek-x">Lùi mép căn tấm trục X</label>
                      <div className="input-unit-wrap">
                        <input
                          id="ws-edge-seek-x"
                          type="number"
                          step="0.5"
                          min="0"
                          max="30"
                          value={draft.edgeSeekOffsetX}
                          onChange={updateNum('edgeSeekOffsetX')}
                        />
                        <span className="input-unit">mm</span>
                      </div>
                    </div>

                    <div className="param-field">
                      <label htmlFor="ws-overcut">Cắt lố mỗi đầu</label>
                      <div className="input-unit-wrap">
                        <input
                          id="ws-overcut"
                          type="number"
                          step="0.5"
                          min="0"
                          max="20"
                          value={draft.overcutMm}
                          onChange={updateNum('overcutMm')}
                        />
                        <span className="input-unit">mm</span>
                      </div>
                    </div>

                    <div className="param-field">
                      <label htmlFor="ws-edit2d-nudge-step">
                        Bước đẩy tinh chỉnh 2D (0.1 đến 50)
                      </label>
                      <div className="input-unit-wrap">
                        <input
                          id="ws-edit2d-nudge-step"
                          type="number"
                          step="0.1"
                          min={CNC_GUARDRAILS.EDIT_2D_DEFAULTS.NUDGE_STEP_MIN_MM}
                          max={CNC_GUARDRAILS.EDIT_2D_DEFAULTS.NUDGE_STEP_MAX_MM}
                          value={draft.edit2DNudgeStepMm}
                          onChange={updateNum('edit2DNudgeStepMm')}
                        />
                        <span className="input-unit">mm</span>
                      </div>
                    </div>
                  </div>

                  <div className="modal-checks-stack">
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
                  </div>
                </div>
              )}

              {activeTab === 'remnant' && (
                <div className="modal-pane">
                  <h3 className="modal-pane-title">Tôn thừa và bảo toàn khung chữ L</h3>
                  <div className="modal-grid-2">
                    <div className="param-field">
                      <label htmlFor="ws-rem-short">Ngưỡng cạnh ngắn tối thiểu</label>
                      <div className="input-unit-wrap">
                        <input
                          id="ws-rem-short"
                          type="number"
                          step="10"
                          min="40"
                          max="1200"
                          value={draft.remnantMinShortMm}
                          onChange={updateNum('remnantMinShortMm')}
                        />
                        <span className="input-unit">mm</span>
                      </div>
                    </div>

                    <div className="param-field">
                      <label htmlFor="ws-rem-long">Ngưỡng cạnh dài tối thiểu</label>
                      <div className="input-unit-wrap">
                        <input
                          id="ws-rem-long"
                          type="number"
                          step="50"
                          min="100"
                          max="3000"
                          value={draft.remnantMinLongMm}
                          onChange={updateNum('remnantMinLongMm')}
                        />
                        <span className="input-unit">mm</span>
                      </div>
                    </div>

                    <div className="param-field">
                      <label htmlFor="ws-rem-clr">
                        Khe an toàn tôn thừa (từ {CNC_GUARDRAILS.MIN_REMNANT_GAP_MM} mm)
                      </label>
                      <div className="input-unit-wrap">
                        <input
                          id="ws-rem-clr"
                          type="number"
                          step="0.5"
                          min={CNC_GUARDRAILS.MIN_REMNANT_GAP_MM}
                          max="50"
                          value={draft.remnantClearanceMm}
                          onChange={updateNum('remnantClearanceMm')}
                        />
                        <span className="input-unit">mm</span>
                      </div>
                    </div>

                    <div className="param-field">
                      <label htmlFor="ws-max-seg">Chiều dài chia đoạn tối đa</label>
                      <div className="input-unit-wrap">
                        <input
                          id="ws-max-seg"
                          type="number"
                          step="100"
                          min="300"
                          max="6000"
                          value={draft.remnantMaxSegmentLengthMm}
                          onChange={updateNum('remnantMaxSegmentLengthMm')}
                        />
                        <span className="input-unit">mm</span>
                      </div>
                    </div>
                  </div>
                  <p className="field-note">
                    Tự giữ tôn thừa đạt ngưỡng cạnh ngắn × cạnh dài (chữ nhật, bám biên vát chéo
                    hoặc bậc thang sạch, lỗ trống hoàn toàn 0 mm cắt). Mảng đặc nặng từ 0.15 m² ưu
                    tiên cầu nối kiêm chẻ xương hoặc xẻ bảo toàn khung chữ L (giữ liền cạnh trái và
                    dưới, chặn xẻ khe hẹp dưới 30 mm).
                  </p>
                </div>
              )}

              {activeTab === 'optimize' && (
                <div className="modal-pane">
                  <h3 className="modal-pane-title">Tự động tối ưu, Gap giữ phôi và cắt nối cầu</h3>
                  <div className="modal-grid-2">
                    <div className="param-field">
                      <label htmlFor="ws-autopilot-unsafe">Ngưỡng giảm thêm tự tắt an toàn</label>
                      <div className="input-unit-wrap">
                        <input
                          id="ws-autopilot-unsafe"
                          type="number"
                          step="0.5"
                          min="0"
                          max="30"
                          value={draft.autoPilotUnsafeMinGainPct}
                          onChange={updateNum('autoPilotUnsafeMinGainPct')}
                        />
                        <span className="input-unit">%</span>
                      </div>
                    </div>

                    <div className="param-field">
                      <label htmlFor="ws-gap-mm">Độ rộng Gap giữ phôi (0.5 đến 1.0)</label>
                      <div className="input-unit-wrap">
                        <input
                          id="ws-gap-mm"
                          type="number"
                          step="0.1"
                          min="0.5"
                          max="1.0"
                          value={draft.microJointMm}
                          onChange={updateNum('microJointMm')}
                        />
                        <span className="input-unit">mm</span>
                      </div>
                    </div>

                    <div className="param-field">
                      <label htmlFor="ws-bridge-dist">Khoảng cách tối đa cắt nối cầu</label>
                      <div className="input-unit-wrap">
                        <input
                          id="ws-bridge-dist"
                          type="number"
                          step="1"
                          min="2"
                          max="100"
                          value={draft.bridgeMaxDistanceMm}
                          onChange={updateNum('bridgeMaxDistanceMm')}
                        />
                        <span className="input-unit">mm</span>
                      </div>
                    </div>

                    <div className="param-field">
                      <label htmlFor="ws-skeleton-bridge-dist">
                        Tầm với cầu nối kiêm chẻ xương (25 đến 600)
                      </label>
                      <div className="input-unit-wrap">
                        <input
                          id="ws-skeleton-bridge-dist"
                          type="number"
                          step="10"
                          min={CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.SKELETON_BRIDGE_MIN_MM}
                          max={CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.SKELETON_BRIDGE_MAX_LIMIT_MM}
                          value={draft.skeletonBridgeMaxDistanceMm}
                          onChange={updateNum('skeletonBridgeMaxDistanceMm')}
                        />
                        <span className="input-unit">mm</span>
                      </div>
                    </div>

                    <div className="param-field">
                      <label htmlFor="ws-small-x">Tự bật Gap khi cạnh X không quá</label>
                      <div className="input-unit-wrap">
                        <input
                          id="ws-small-x"
                          type="number"
                          step="5"
                          min="0"
                          max="600"
                          value={draft.smallPartMaxXMm}
                          onChange={updateNum('smallPartMaxXMm')}
                        />
                        <span className="input-unit">mm</span>
                      </div>
                    </div>

                    <div className="param-field">
                      <label htmlFor="ws-small-both">Hoặc cả 2 chiều X và Y không quá</label>
                      <div className="input-unit-wrap">
                        <input
                          id="ws-small-both"
                          type="number"
                          step="10"
                          min="0"
                          max="600"
                          value={draft.smallPartBothLtMm}
                          onChange={updateNum('smallPartBothLtMm')}
                        />
                        <span className="input-unit">mm</span>
                      </div>
                    </div>

                    <div className="param-field modal-field-span-2">
                      <label htmlFor="ws-split-saving">
                        Ngưỡng tiết kiệm xẻ nửa cho mỗi điểm bắt đầu thêm
                      </label>
                      <div className="input-unit-wrap">
                        <input
                          id="ws-split-saving"
                          type="number"
                          step="10"
                          min="0"
                          max="1000"
                          value={draft.splitHalfMinSavingPerPierceMm}
                          onChange={updateNum('splitHalfMinSavingPerPierceMm')}
                        />
                        <span className="input-unit">mm</span>
                      </div>
                    </div>
                  </div>
                  <p className="field-note">
                    Khi nạp tệp, phần mềm tự đánh giá đủ 8 tổ hợp cắt sau khi ghép tôn thừa và chỉ
                    tự bỏ tích Cắt an toàn nếu tổng quãng đường giảm thêm từ ngưỡng % trên trở lên.
                  </p>
                </div>
              )}

              {activeTab === 'folders' && supportsDirectoryAccess && (
                <div className="modal-pane">
                  <h3 className="modal-pane-title">Thư mục gốc CNC và sao lưu bản gốc</h3>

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
                            Liệt kê toàn bộ thư mục lệnh sản xuất bên trong để bấm mở nhanh một chạm
                            từ nút Mở thư mục trên thanh đầu trang.
                          </span>
                        </>
                      ) : (
                        <span className="field-note">
                          Chưa chọn thư mục cha chứa các thư mục lệnh sản xuất trên máy tính hoặc
                          Google Drive.
                        </span>
                      )}
                    </div>
                    <div className="backup-dir-actions">
                      <button
                        type="button"
                        className="btn-secondary btn-sm"
                        onClick={onPickCncRootDirectory}
                      >
                        <IconFolder className="ui-icon-xs" />
                        <span>{cncRootName ? 'Đổi thư mục gốc' : 'Chọn thư mục gốc'}</span>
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
                              ? `Dùng trực tiếp thư mục ${backupRootName}.`
                              : `Tự tạo thư mục con ${BACKUP_ROOT_DIR_NAME} bên trong "${backupRootName}".`}
                          </span>
                        </>
                      ) : (
                        <span className="field-note">
                          Chưa chọn vị trí lưu bản gốc ngoài (phần mềm sẽ hỏi ở lần lưu đè đầu
                          tiên).
                        </span>
                      )}
                    </div>
                    <div className="backup-dir-actions">
                      <button
                        type="button"
                        className="btn-secondary btn-sm"
                        onClick={onPickBackupRootDirectory}
                      >
                        <span>{backupRootName ? 'Đổi nơi sao lưu' : 'Chọn nơi sao lưu'}</span>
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
                        Phiên làm việc mới cần xác nhận lại quyền đọc ghi một lần cho các thư mục đã
                        nhớ.
                      </span>
                      <button
                        type="button"
                        className="btn-dir-reconnect btn-sm"
                        disabled={isReconnectingDirs}
                        onClick={onReconnectDirectories}
                      >
                        <IconWarning className="ui-icon-xs" />
                        <span>
                          {isReconnectingDirs ? 'Đang kết nối lại...' : 'Kết nối lại thư mục CNC'}
                        </span>
                      </button>
                    </div>
                  ) : null}

                  <p className="field-note">
                    Mỗi khi bấm Lưu đè thư mục, bản gốc chưa tối ưu được di chuyển nguyên tên sang{' '}
                    <code>{BACKUP_ROOT_DIR_NAME}</code> và tệp thành phẩm lưu dưới hậu tố{' '}
                    <code>_Rebuild.CNC</code>, giữ sạch 100% thư mục cắt CNC.
                  </p>
                </div>
              )}
            </div>
          </div>

          <div className="workshop-modal-footer">
            <button type="button" className="btn-ghost" onClick={handleResetDefaults}>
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
