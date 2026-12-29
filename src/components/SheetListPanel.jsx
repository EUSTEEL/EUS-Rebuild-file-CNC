import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { REMNANT_MODES } from '../core/index.js';

const SAMPLE_FILES = ['197.CNC', '16617.CNC'];
const EMPTY_SUBDIRS = [];

const REMNANT_BADGE_MAP = {
  [REMNANT_MODES.OFF]: 'Tắt',
  [REMNANT_MODES.RECT_ONLY]: 'Chỉ khoanh chữ nhật',
  [REMNANT_MODES.CONTOUR_EXTEND]: 'Khoanh bám biên',
  [REMNANT_MODES.SMART]: 'Thông minh',
};

export function SheetListPanel({
  sheets,
  selectedId,
  sheetConfigsById,
  defaultRemnantMode,
  canDownloadBatch,
  isExportingBatch,
  supportsDirectoryAccess = false,
  hasCncRoot = false,
  cncRootName = '',
  cncRootGranted = false,
  needsDirectoryReconnect = false,
  isReconnectingDirs = false,
  cncSubdirs = EMPTY_SUBDIRS,
  isLoadingSubdirs = false,
  activeDirectoryName = '',
  hasActiveDirectory = false,
  skippedRebuiltCount = 0,
  isOpeningDir = false,
  isSavingDir = false,
  onPickCncRootDirectory,
  onReconnectDirectories,
  onRefreshCncSubdirectories,
  onOpenSubdirectory,
  onOpenDirectory,
  onViewRebuiltFiles,
  onOverwriteDirectory,
  onSelectSheet,
  onRemoveSheet,
  onUploadFiles,
  onLoadSample,
  onDownloadBatchZip,
  loadingSample,
}) {
  const [isDragging, setIsDragging] = useState(false);
  const [subdirQuery, setSubdirQuery] = useState('');
  const deferredSubdirQuery = useDeferredValue(subdirQuery);
  const fileInputRef = useRef(null);
  const itemRefs = useRef(new Map());

  const filteredSubdirs = useMemo(() => {
    const q = deferredSubdirQuery.trim().toLowerCase();
    if (!q) return cncSubdirs;
    return cncSubdirs.filter((dir) => dir.name.toLowerCase().includes(q));
  }, [cncSubdirs, deferredSubdirQuery]);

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

  const busyDirAction = isOpeningDir || isSavingDir || isReconnectingDirs;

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
          <p className="dropzone-hint">Tự động tối ưu khi nạp · Phím ↑↓←→ đổi tấm nhanh</p>
        </div>

        {supportsDirectoryAccess ? (
          <div className="dir-open-box">
            {needsDirectoryReconnect ? (
              <div className="dir-reconnect-card">
                {hasCncRoot && cncRootName ? (
                  <span className="dir-root-caption" title={`Thư mục gốc CNC: ${cncRootName}`}>
                    Gốc CNC: <strong>{cncRootName}</strong>
                  </span>
                ) : null}
                <button
                  type="button"
                  className="btn-dir-reconnect btn-dir-open"
                  disabled={busyDirAction}
                  onClick={onReconnectDirectories}
                  title="Xác nhận lại quyền đọc ghi 1 lần duy nhất cho cả phiên làm việc"
                >
                  {isReconnectingDirs ? 'Đang kết nối lại...' : 'Kết nối lại thư mục CNC'}
                </button>
              </div>
            ) : null}

            {!hasCncRoot ? (
              <button
                type="button"
                className="btn-dir-root-pick btn-dir-open"
                disabled={busyDirAction}
                onClick={onPickCncRootDirectory}
                title="Chọn 1 lần thư mục cha chứa các thư mục lệnh sản xuất để mở 1 chạm không hiện hộp thoại"
              >
                Chọn thư mục gốc CNC
              </button>
            ) : cncRootGranted ? (
              <div className="cnc-root-browser">
                <div className="cnc-root-header">
                  <span className="cnc-root-title" title={`Thư mục gốc CNC: ${cncRootName}`}>
                    Gốc: <strong>{cncRootName}</strong>
                  </span>
                  <div className="cnc-root-header-actions">
                    <button
                      type="button"
                      className="btn-ghost btn-xs"
                      disabled={busyDirAction || isLoadingSubdirs}
                      onClick={onRefreshCncSubdirectories}
                      title="Quét lại danh sách thư mục lệnh sản xuất mới"
                    >
                      {isLoadingSubdirs ? '...' : 'Làm mới'}
                    </button>
                    <button
                      type="button"
                      className="btn-ghost btn-xs"
                      disabled={busyDirAction}
                      onClick={onPickCncRootDirectory}
                      title="Đổi sang Thư mục gốc CNC khác"
                    >
                      Đổi
                    </button>
                  </div>
                </div>

                <input
                  type="search"
                  className="lsx-search-input"
                  value={subdirQuery}
                  onChange={(e) => setSubdirQuery(e.target.value)}
                  placeholder="Tìm mã LSX..."
                  aria-label="Tìm nhanh thư mục theo mã LSX"
                />

                {isLoadingSubdirs ? (
                  <p className="lsx-list-empty">Đang quét danh sách LSX...</p>
                ) : filteredSubdirs.length === 0 ? (
                  <p className="lsx-list-empty">
                    {cncSubdirs.length === 0
                      ? 'Chưa có thư mục lệnh sản xuất nào'
                      : 'Không tìm thấy mã LSX phù hợp'}
                  </p>
                ) : (
                  <ul className="lsx-subdir-list" aria-label="Danh sách thư mục lệnh sản xuất">
                    {filteredSubdirs.map((sub) => {
                      const isCurrent =
                        hasActiveDirectory &&
                        activeDirectoryName.toLowerCase() === sub.name.toLowerCase();
                      return (
                        <li key={sub.name}>
                          <button
                            type="button"
                            className={`lsx-subdir-btn ${isCurrent ? 'lsx-subdir-btn-active' : ''}`}
                            disabled={busyDirAction}
                            onClick={() => onOpenSubdirectory(sub)}
                            title={`Mở nhanh thư mục ${sub.name}`}
                          >
                            <span className="lsx-subdir-name">{sub.name}</span>
                            {isCurrent ? <span className="lsx-subdir-dot" aria-hidden="true" /> : null}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            ) : null}

            <button
              type="button"
              className="btn-secondary btn-dir-open"
              disabled={busyDirAction}
              onClick={onOpenDirectory}
              title="Mở một thư mục cắt lẻ nằm ngoài Thư mục gốc CNC"
            >
              {isOpeningDir ? 'Đang quét thư mục...' : 'Mở thư mục lẻ'}
            </button>

            {hasActiveDirectory && activeDirectoryName ? (
              <div className="active-dir-chip" title={`Thư mục đang mở: ${activeDirectoryName}`}>
                <span>Đang mở:</span>
                <strong>{activeDirectoryName}</strong>
              </div>
            ) : null}
            {hasActiveDirectory && skippedRebuiltCount > 0 ? (
              <button
                type="button"
                className="btn-ghost btn-sm"
                disabled={busyDirAction}
                onClick={onViewRebuiltFiles}
                title="Mở xem mô phỏng các tệp đã tối ưu trong thư mục đang chọn"
              >
                Xem lại tệp đã tối ưu ({skippedRebuiltCount})
              </button>
            ) : null}
          </div>
        ) : null}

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
              Kéo thả tệp <code>.CNC</code> vào khung trên, mở thư mục trực tiếp hoặc bấm nút nạp nhanh{' '}
              <code>197.CNC</code> / <code>16617.CNC</code>.
            </p>
          </div>
        ) : (
          <>
            <ul className="sheet-items">
              {sheets.map((item) => {
                const isSelected = item.id === selectedId;
                const isRebuiltFile = Boolean(item.isRebuiltFile || item.alreadyOptimized);
                const hasCamductErr = !isRebuiltFile && item.validation.hasCamductErrors;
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
                const cfg = sheetConfigsById?.[item.id];
                const sheetRemnantMode = cfg?.remnantMode ?? defaultRemnantMode;
                const remnantLabel = REMNANT_BADGE_MAP[sheetRemnantMode] || 'Tắt';
                const hasGapOnSheet = Boolean(cfg?.microJointEnabled);
                const isUnsafe = !isRebuiltFile && (cfg ? cfg.safeCutEnabled === false : false);
                const isPendingAuto = !isRebuiltFile && cfg?.autoPilotStatus === 'pending';
                const holeLabel = cfg?.holeCutMode === 'after' ? 'Sau' : 'Trước';
                const hasBridge = Boolean(cfg?.bridgeCutEnabled);
                const dividerCount = item.validation.dividers?.length ?? 0;
                const nestedCount = item.validation.nestedParts?.length ?? 0;

                const cardClasses = [
                  'sheet-card',
                  isSelected ? 'sheet-card-active' : 'sheet-card-compact',
                  isUnsafe ? 'sheet-card-unsafe' : '',
                ]
                  .filter(Boolean)
                  .join(' ');

                return (
                  <li
                    key={item.id}
                    ref={(node) => {
                      if (node) itemRefs.current.set(item.id, node);
                      else itemRefs.current.delete(item.id);
                    }}
                    className={cardClasses}
                    onClick={() => onSelectSheet(item.id)}
                  >
                    <div className="sheet-card-top">
                      <span className="sheet-name" title={item.name}>
                        {item.name}
                      </span>
                      <div className="sheet-card-actions">
                        {(!isRebuiltFile || isOverY) && (
                          <span className={`status-pill ${statusClass}`}>{statusText}</span>
                        )}
                        {isRebuiltFile && (
                          <span
                            className="status-pill status-optimized"
                            title="Tệp đã có đuôi _Rebuild.CNC — chế độ chỉ xem mô phỏng, không chạy lại Tối Ưu"
                          >
                            Đã tối ưu
                          </span>
                        )}
                        {!isRebuiltFile && item.hasGeometryEdits && (
                          <span
                            className="status-pill status-edited"
                            title="Bố trí hình học 2D của tấm này đã được chỉnh sửa tay"
                          >
                            Đã sửa 2D
                          </span>
                        )}
                        {isPendingAuto ? (
                          <span
                            className="status-pill status-pending"
                            title="Đang tự động đánh giá 8 tổ hợp cắt"
                          >
                            Đang tối ưu
                          </span>
                        ) : (
                          isUnsafe && (
                            <span
                              className="status-pill status-unsafe"
                              title="Tấm này đang bỏ tích Cắt An Toàn (chú ý kiểm tra va chạm đầu cắt)"
                            >
                              ⚠ Không AT
                            </span>
                          )
                        )}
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
                        <div className="sheet-meta">
                          <span>Lỗ: {holeLabel}</span>
                          <span>·</span>
                          <span>Nối cầu: {hasBridge ? 'Bật' : 'Tắt'}</span>
                          <span>·</span>
                          <span className={isUnsafe ? 'text-unsafe-inline' : undefined}>
                            AT: {isUnsafe ? 'Tắt' : 'Bật'}
                          </span>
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

            {supportsDirectoryAccess && hasActiveDirectory && (
              <div className="dir-batch-actions">
                <button
                  type="button"
                  className="btn-dir-overwrite btn-batch-list"
                  disabled={!canDownloadBatch || isSavingDir}
                  onClick={onOverwriteDirectory}
                >
                  {isSavingDir ? 'Đang lưu...' : 'Lưu đè thư mục'}
                </button>
              </div>
            )}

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
