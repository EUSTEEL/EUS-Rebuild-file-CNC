import { useEffect, useRef, useState } from 'react';
import { REMNANT_MODES } from '../core/index.js';

const SAMPLE_FILES = ['197.CNC', '16617.CNC'];

const REMNANT_BADGE_MAP = {
  [REMNANT_MODES.OFF]: 'Tắt',
  [REMNANT_MODES.SMART]: 'Tự động thông minh',
  [REMNANT_MODES.REMNANT_ONLY]: 'Chỉ khoanh tôn thừa',
};

export function SheetListPanel({
  sheets,
  selectedId,
  remnantModeBySheet,
  microJointEnabledBySheet,
  defaultRemnantMode,
  canDownloadBatch,
  isExportingBatch,
  onSelectSheet,
  onRemoveSheet,
  onUploadFiles,
  onLoadSample,
  onDownloadBatchZip,
  loadingSample,
}) {
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef(null);
  const itemRefs = useRef(new Map());

  useEffect(() => {
    if (!selectedId) return;
    const el = itemRefs.current.get(selectedId);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [selectedId]);

  const handleDragOver = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(true);
  };

  const handleDragLeave = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  };

  const handleDrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (e.dataTransfer?.files?.length) {
      onUploadFiles(e.dataTransfer.files);
    }
  };

  const handleFileChange = (e) => {
    if (e.target.files?.length) {
      onUploadFiles(e.target.files);
      e.target.value = '';
    }
  };

  return (
    <aside className="panel panel-left" aria-label="Danh sách tấm">
      <div className="panel-header">
        <h2>Danh sách tấm</h2>
        <span
          className="badge"
          title="Dùng phím mũi tên ↑ ↓ ← → để chuyển nhanh giữa các tấm"
        >
          {sheets.length} tấm
        </span>
      </div>

      <div className="panel-body sheet-list-body">
        <div
          className={`dropzone ${isDragging ? 'dropzone-active' : ''}`}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          onClick={() => fileInputRef.current?.click()}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              fileInputRef.current?.click();
            }
          }}
        >
          <input
            ref={fileInputRef}
            type="file"
            accept=".cnc,.CNC"
            multiple
            hidden
            onChange={handleFileChange}
          />
          <p className="dropzone-title">Kéo thả hoặc chọn tệp .CNC</p>
          <p className="dropzone-hint">Hỗ trợ nạp nhiều tấm · Phím ↑↓←→ đổi tấm nhanh</p>
        </div>

        <div className="sample-bar">
          <span className="sample-label">Nạp nhanh tệp mẫu xưởng:</span>
          <div className="sample-buttons">
            {SAMPLE_FILES.map((name) => (
              <button
                key={name}
                type="button"
                className="btn-sample"
                disabled={loadingSample === name}
                onClick={() => onLoadSample(name)}
              >
                {loadingSample === name ? 'Đang nạp...' : name}
              </button>
            ))}
          </div>
        </div>

        {sheets.length === 0 ? (
          <div className="empty-box">
            <p className="empty-title">Chưa có tấm nào</p>
            <p className="empty-hint">
              Kéo thả tệp <code>.CNC</code> vào khung trên hoặc bấm nút nạp nhanh{' '}
              <code>197.CNC</code> / <code>16617.CNC</code>.
            </p>
          </div>
        ) : (
          <>
            <ul className="sheet-items">
              {sheets.map((item) => {
                const isSelected = item.id === selectedId;
                const hasCamductErr = item.validation.hasCamductErrors;
                const isOverY = item.validation.exceedsMaxY;
                const statusClass =
                  hasCamductErr || isOverY ? 'status-danger' : 'status-ok';
                const statusText = hasCamductErr
                  ? `Lỗi (${item.validation.camductErrors.length})`
                  : isOverY
                    ? 'Vượt khổ Y'
                    : 'Đạt';
                const ripLabel = item.validation.ripCut
                  ? `Cắt đứt X${item.validation.ripCut.contour.startPoint.x.toFixed(1)}`
                  : 'Không có cắt đứt';
                const sheetRemnantMode =
                  remnantModeBySheet?.[item.id] ?? defaultRemnantMode;
                const remnantLabel = REMNANT_BADGE_MAP[sheetRemnantMode] || 'Tắt';
                const hasGapOnSheet = Boolean(microJointEnabledBySheet?.[item.id]);
                const dividerCount = item.validation.dividers?.length ?? 0;
                const nestedCount = item.validation.nestedParts?.length ?? 0;

                return (
                  <li
                    key={item.id}
                    ref={(node) => {
                      if (node) itemRefs.current.set(item.id, node);
                      else itemRefs.current.delete(item.id);
                    }}
                    className={`sheet-card ${isSelected ? 'sheet-card-active' : 'sheet-card-compact'}`}
                    onClick={() => onSelectSheet(item.id)}
                  >
                    <div className="sheet-card-top">
                      <span className="sheet-name" title={item.name}>
                        {item.name}
                      </span>
                      <div className="sheet-card-actions">
                        <span className={`status-pill ${statusClass}`}>{statusText}</span>
                        <button
                          type="button"
                          className="btn-icon-remove"
                          title="Xóa tấm này"
                          aria-label={`Xóa ${item.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onRemoveSheet(item.id);
                          }}
                        >
                          ×
                        </button>
                      </div>
                    </div>

                    {isSelected && (
                      <div className="sheet-card-details">
                        <div className="sheet-meta">
                          <span>
                            {item.validation.parts.length} chi tiết
                            {nestedCount > 0 ? ` (${nestedCount} lồng)` : ''}
                          </span>
                          <span>·</span>
                          <span>{item.validation.holes.length} lỗ</span>
                          {dividerCount > 0 && (
                            <>
                              <span>·</span>
                              <span>{dividerCount} đường chia</span>
                            </>
                          )}
                        </div>
                        <div className="sheet-meta">
                          <span>
                            Rộng Y: {item.validation.partsBounds.maxY.toFixed(1)} mm
                          </span>
                          <span>·</span>
                          <span>
                            Dài X: {item.validation.bounds.maxX.toFixed(1)} mm
                          </span>
                        </div>
                        <div className="sheet-meta">
                          <span>{ripLabel}</span>
                          <span>·</span>
                          <span>Gap: {hasGapOnSheet ? 'Bật' : 'Tắt'}</span>
                        </div>
                        <div className="sheet-meta sheet-meta-remnant">
                          <span>Tôn thừa: {remnantLabel}</span>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>

            <button
              type="button"
              className="btn-secondary btn-batch-list"
              disabled={!canDownloadBatch || isExportingBatch}
              onClick={onDownloadBatchZip}
            >
              {isExportingBatch
                ? 'Đang đóng gói .ZIP...'
                : canDownloadBatch
                  ? `Tải tất cả ${sheets.length} tấm (.ZIP)`
                  : 'Chưa có thay đổi để tải .ZIP'}
            </button>
          </>
        )}
      </div>
    </aside>
  );
}
