import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { evaluateSheetYOverflowStatus } from '../core/index.js';
import {
  IconChevronLeft,
  IconClose,
  IconFileList,
  IconPlus,
  IconSearch,
  IconTrash,
  IconWarning,
} from './UiIcons.jsx';

const EMPTY_SAMPLES = [];

function formatLengthMeters(mm) {
  if (!Number.isFinite(mm)) return '—';
  if (mm >= 1000) return `${(mm / 1000).toFixed(2)} m`;
  return `${mm.toFixed(0)} mm`;
}

const SheetRowItem = memo(function SheetRowItem({
  id,
  name,
  partsCount,
  maxX,
  camductErrorCount,
  isSelected,
  isRebuiltFile,
  hasCamductErr,
  isOverY,
  isYAutoFixed,
  isYBlocking,
  isUnsafe,
  isEdited,
  isPendingAuto,
  gapCount,
  bridgeCount,
  onSelectSheet,
  onRemoveSheet,
}) {
  const cardClasses = [
    'sheet-row-card',
    isSelected ? 'sheet-row-card-active' : '',
    isUnsafe || (isOverY && isYAutoFixed) ? 'sheet-row-card-unsafe' : '',
    hasCamductErr || isYBlocking ? 'sheet-row-card-danger' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const hasSecondaryTags =
    gapCount > 0 || bridgeCount > 0 || isEdited || (isOverY && isYAutoFixed && isUnsafe);

  return (
    <li
      data-sheet-id={id}
      className={cardClasses}
      onClick={() => onSelectSheet(id)}
    >
      <div className="sheet-row-top">
        <span className="sheet-row-name mono" title={name}>
          {name}
        </span>
        <button
          type="button"
          className="btn-icon-remove sheet-row-remove"
          title={`Xóa ${name}`}
          aria-label={`Xóa ${name}`}
          onClick={(e) => {
            e.stopPropagation();
            onRemoveSheet(id);
          }}
        >
          <IconClose className="ui-icon-xs" />
        </button>
      </div>

      <div className="sheet-row-bottom">
        <div className="sheet-row-badges">
          {isRebuiltFile ? (
            <span
              className="s-badge s-badge-rebuilt"
              title="Tệp đã tối ưu, chế độ chỉ xem mô phỏng"
            >
              Đã tối ưu
            </span>
          ) : hasCamductErr ? (
            <>
              <span className="s-badge s-badge-danger">
                Lỗi {camductErrorCount}
              </span>
              {isOverY ? (
                <span className="s-badge s-badge-danger">Vượt khổ Y</span>
              ) : null}
              {isYAutoFixed ? (
                <span
                  className="s-badge s-badge-fixed"
                  title="Đã tự kéo lọt khổ Y cho phép, được phép lưu đè"
                >
                  Đã Fix
                </span>
              ) : null}
            </>
          ) : isOverY ? (
            <>
              <span
                className="s-badge s-badge-danger"
                title={
                  isYAutoFixed
                    ? 'Tấm gốc vượt khổ Y và đã được tự động kéo lọt vùng cho phép'
                    : 'Tấm vượt khổ Y chưa xử lý được, đang chặn Lưu đè thư mục'
                }
              >
                Vượt khổ Y
              </span>
              {isYAutoFixed ? (
                <span
                  className="s-badge s-badge-fixed"
                  title="Đã tự kéo lọt khổ Y cho phép (Y từ 2.0 đến 1202.0 mm), được phép lưu đè"
                >
                  Đã Fix
                </span>
              ) : null}
            </>
          ) : isPendingAuto ? (
            <span className="s-badge s-badge-pending">Đang tối ưu</span>
          ) : isUnsafe ? (
            <span
              className="s-badge s-badge-warn"
              title="Tấm này đang tắt Cắt an toàn, cần kiểm tra va chạm đầu cắt"
            >
              <IconWarning className="ui-icon-xxs" />
              <span>Tắt an toàn</span>
            </span>
          ) : (
            <span className="s-status-ok">
              <i className="s-dot-ok" aria-hidden="true" />
              Đạt
            </span>
          )}
        </div>

        <span className="sheet-row-metrics mono">
          {partsCount} phôi · {formatLengthMeters(maxX)}
        </span>
      </div>

      {hasSecondaryTags ? (
        <div className="sheet-row-tags">
          {isOverY && isYAutoFixed && isUnsafe ? (
            <span
              className="s-badge s-badge-warn"
              title="Tấm này đang tắt Cắt an toàn, cần kiểm tra va chạm đầu cắt"
            >
              <IconWarning className="ui-icon-xxs" />
              <span>Tắt an toàn</span>
            </span>
          ) : null}

          {gapCount > 0 ? (
            <span
              className="s-badge s-badge-gap"
              title={`Tấm có ${gapCount} phôi bật Gap giữ phôi`}
            >
              <i className="s-dot-gap" aria-hidden="true" />
              <span>Gap</span>
            </span>
          ) : null}

          {bridgeCount > 0 ? (
            <span
              className="s-badge s-badge-bridge"
              title={`Tấm có ${bridgeCount} mạch cắt nối cầu`}
            >
              <i className="s-dot-bridge" aria-hidden="true" />
              <span>Bridge</span>
            </span>
          ) : null}

          {isEdited ? (
            <span
              className="s-badge s-badge-edited"
              title="Bố trí hình học 2D đã được chỉnh sửa"
            >
              Sửa 2D
            </span>
          ) : null}
        </div>
      ) : null}
    </li>
  );
});

export const SheetListPanel = memo(function SheetListPanel({
  sheets,
  selectedId,
  sheetConfigsById,
  sampleFiles = EMPTY_SAMPLES,
  loadingSample,
  resetNonce = 0,
  onSelectSheet,
  onRemoveSheet,
  onClearAllSheets,
  onUploadFiles,
  onLoadSample,
  onCollapse,
}) {
  const [isDragging, setIsDragging] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState('all'); // 'all' | 'warn' | 'edited'
  const [isSamplePopoverOpen, setIsSamplePopoverOpen] = useState(false);
  const [sampleQuery, setSampleQuery] = useState('');

  const deferredSearch = useDeferredValue(searchQuery);
  const deferredSampleQuery = useDeferredValue(sampleQuery);
  const fileInputRef = useRef(null);
  const listContainerRef = useRef(null);
  const samplePopoverRef = useRef(null);
  const sampleSearchInputRef = useRef(null);

  useEffect(() => {
    if (resetNonce <= 0) return;
    setSearchQuery('');
    setFilterMode('all');
    setIsSamplePopoverOpen(false);
    setSampleQuery('');
  }, [resetNonce]);

  useEffect(() => {
    if (!selectedId || !listContainerRef.current) return;
    const escapedId =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(String(selectedId))
        : String(selectedId).replace(/"/g, '\\"');
    const el = listContainerRef.current.querySelector(`li[data-sheet-id="${escapedId}"]`);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest', behavior: 'auto' });
    }
  }, [selectedId]);

  useEffect(() => {
    if (!isSamplePopoverOpen) return undefined;
    const raf = window.requestAnimationFrame(() => {
      sampleSearchInputRef.current?.focus();
    });
    const onPointerDown = (e) => {
      if (samplePopoverRef.current && !samplePopoverRef.current.contains(e.target)) {
        setIsSamplePopoverOpen(false);
      }
    };
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        setIsSamplePopoverOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [isSamplePopoverOpen]);

  const loadedNameSet = useMemo(
    () => new Set(sheets.map((s) => (s.name || '').trim().toLowerCase())),
    [sheets],
  );

  const filteredSamples = useMemo(() => {
    const q = deferredSampleQuery.trim().toLowerCase();
    if (!q) return sampleFiles;
    return sampleFiles.filter((name) => name.toLowerCase().includes(q));
  }, [sampleFiles, deferredSampleQuery]);

  // Tách selectedId khỏi useMemo lọc danh sách để chuyển tấm không phải duyệt lại 35–50 tấm
  const { counts, filteredSheets } = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    let warnCount = 0;
    let editedCount = 0;
    const matched = [];

    for (let i = 0; i < sheets.length; i += 1) {
      const item = sheets[i];
      const isRebuiltFile = Boolean(item.isRebuiltFile || item.alreadyOptimized);
      const hasCamductErr = !isRebuiltFile && item.validation.hasCamductErrors;
      const yStatus = item.yOverflowStatus ?? evaluateSheetYOverflowStatus(item);
      const isOverY = !isRebuiltFile && Boolean(yStatus.showOverYBadge);
      const isYAutoFixed = !isRebuiltFile && Boolean(yStatus.showFixedBadge);
      const isYBlocking = !isRebuiltFile && Boolean(yStatus.isBlocking);
      const cfg = sheetConfigsById?.[item.id];
      const isUnsafe = !isRebuiltFile && (cfg ? cfg.safeCutEnabled === false : false);
      const hasWarn = hasCamductErr || isOverY || isUnsafe;
      const isEdited = !isRebuiltFile && Boolean(item.hasGeometryEdits);
      const isPendingAuto = !isRebuiltFile && cfg?.autoPilotStatus === 'pending';
      const isOptimalMode = !cfg || cfg.selectedMode !== 'original';
      const gapCount =
        !isRebuiltFile && isOptimalMode && Number(cfg?.gapCount) > 0
          ? Number(cfg.gapCount)
          : 0;
      const bridgeCount =
        !isRebuiltFile && isOptimalMode && !isPendingAuto && Number(cfg?.bridgeCount) > 0
          ? Number(cfg.bridgeCount)
          : 0;

      if (hasWarn) warnCount += 1;
      if (isEdited) editedCount += 1;

      if (filterMode === 'warn' && !hasWarn) continue;
      if (filterMode === 'edited' && !isEdited) continue;
      if (q && !(item.name || '').toLowerCase().includes(q)) continue;

      matched.push({
        id: item.id,
        name: item.name,
        partsCount: item.validation.parts.length,
        maxX: item.validation.bounds.maxX,
        camductErrorCount: item.validation.camductErrors.length,
        isRebuiltFile,
        hasCamductErr,
        isOverY,
        isYAutoFixed,
        isYBlocking,
        isUnsafe,
        isEdited,
        isPendingAuto,
        gapCount,
        bridgeCount,
      });
    }

    return {
      counts: {
        all: sheets.length,
        warn: warnCount,
        edited: editedCount,
      },
      filteredSheets: matched,
    };
  }, [sheets, sheetConfigsById, deferredSearch, filterMode]);

  const selectedPosition = useMemo(() => {
    if (!selectedId) return -1;
    const idx = sheets.findIndex((s) => s.id === selectedId);
    return idx >= 0 ? idx + 1 : -1;
  }, [sheets, selectedId]);

  const handleDragOver = useCallback((e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(true);
  }, []);

  const handleDragLeave = useCallback((e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  }, []);

  const handleDrop = useCallback(
    (e) => {
      e.preventDefault();
      e.stopPropagation();
      setIsDragging(false);
      if (e.dataTransfer?.files?.length) {
        onUploadFiles(e.dataTransfer.files);
      }
    },
    [onUploadFiles],
  );

  const handleFileChange = useCallback(
    (e) => {
      if (e.target.files?.length) {
        onUploadFiles(e.target.files);
        e.target.value = '';
      }
    },
    [onUploadFiles],
  );

  return (
    <aside
      className={`panel panel-left ${isDragging ? 'panel-left-dragging' : ''}`}
      aria-label="Danh sách tấm"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className="panel-header left-panel-header">
        <div className="panel-title-group">
          <h2>Danh sách tấm</h2>
          <span className="count-pill mono" title="Tổng số tấm đang mở">
            {sheets.length}
          </span>
        </div>
        <button
          type="button"
          className="btn-icon-ghost"
          onClick={onCollapse}
          title="Thu gọn danh sách tấm để mở rộng Bản vẽ 2D"
          aria-label="Thu gọn danh sách tấm"
        >
          <IconChevronLeft className="ui-icon-sm" />
        </button>
      </div>

      <div className="left-tools-bar">
        <input
          ref={fileInputRef}
          type="file"
          accept=".cnc,.CNC"
          multiple
          hidden
          onChange={handleFileChange}
        />

        <div className="left-add-row">
          <button
            type="button"
            className={`btn-drop-compact ${isDragging ? 'btn-drop-compact-active' : ''}`}
            onClick={() => fileInputRef.current?.click()}
            title="Kéo thả tệp CNC vào cột này hoặc bấm để chọn nhiều tệp"
          >
            <IconPlus className="ui-icon-xs" />
            <span>Tệp</span>
          </button>

          <div className="sample-popover-anchor" ref={samplePopoverRef}>
            <button
              type="button"
              className={`btn-sample-trigger ${isSamplePopoverOpen ? 'btn-sample-trigger-open' : ''}`}
              aria-expanded={isSamplePopoverOpen}
              aria-haspopup="dialog"
              onClick={() => setIsSamplePopoverOpen((v) => !v)}
              title="Mở danh sách tệp mẫu xưởng để nạp nhanh từng tệp"
            >
              <IconFileList className="ui-icon-xs" />
              <span>Danh sách tệp mẫu</span>
            </button>

            {isSamplePopoverOpen && (
              <div
                className="workbench-popover sample-popover"
                role="dialog"
                aria-label="Danh sách tệp mẫu xưởng"
              >
                <div className="popover-head">
                  <span className="popover-title">Danh sách tệp mẫu</span>
                  <span className="count-pill mono">{sampleFiles.length} tệp</span>
                </div>
                <div className="search-input-wrap">
                  <IconSearch className="search-input-icon" />
                  <input
                    ref={sampleSearchInputRef}
                    type="search"
                    className="compact-search-input"
                    value={sampleQuery}
                    onChange={(e) => setSampleQuery(e.target.value)}
                    placeholder="Tìm tên tệp mẫu..."
                    aria-label="Tìm tên tệp mẫu"
                  />
                </div>
                {filteredSamples.length === 0 ? (
                  <p className="popover-empty">Không tìm thấy tệp mẫu phù hợp</p>
                ) : (
                  <ul className="sample-popover-list">
                    {filteredSamples.map((name) => {
                      const isLoaded = loadedNameSet.has(name.toLowerCase());
                      const isLoading = loadingSample === name;
                      return (
                        <li key={name}>
                          <button
                            type="button"
                            className={`sample-popover-item ${isLoaded ? 'sample-popover-item-loaded' : ''}`}
                            disabled={Boolean(loadingSample)}
                            onClick={() => onLoadSample(name)}
                          >
                            <span className="mono sample-item-name">{name}</span>
                            <span className="sample-item-state">
                              {isLoading ? 'Đang nạp...' : isLoaded ? 'Đã mở' : 'Nạp'}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}
          </div>
        </div>

        {sheets.length > 0 ? (
          <button
            type="button"
            className="btn-clear-sheet-list"
            onClick={() => onClearAllSheets?.()}
            title="Xóa toàn bộ tệp đã nạp và làm trống danh sách để nạp lô mới"
          >
            <IconTrash className="ui-icon-xs" />
            <span>Xóa danh sách</span>
          </button>
        ) : null}

        <div className="search-input-wrap">
          <IconSearch className="search-input-icon" />
          <input
            type="search"
            className="compact-search-input"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Tìm tên tấm trong lô..."
            aria-label="Tìm tên tấm trong lô"
          />
        </div>

        <div className="sheet-filter-row" role="tablist" aria-label="Lọc danh sách tấm">
          <button
            type="button"
            role="tab"
            aria-selected={filterMode === 'all'}
            className={`filter-chip ${filterMode === 'all' ? 'filter-chip-active' : ''}`}
            onClick={() => setFilterMode('all')}
          >
            Tất cả <span className="mono">{counts.all}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filterMode === 'warn'}
            className={`filter-chip ${counts.warn > 0 ? 'filter-chip-warn' : ''} ${
              filterMode === 'warn' ? 'filter-chip-warn-active' : ''
            }`}
            onClick={() => setFilterMode('warn')}
            title="Lọc các tấm đang tắt Cắt an toàn, có lỗi bản vẽ hoặc vượt khổ Y"
          >
            Cảnh báo <span className="mono">{counts.warn}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filterMode === 'edited'}
            className={`filter-chip ${filterMode === 'edited' ? 'filter-chip-active' : ''}`}
            onClick={() => setFilterMode('edited')}
            title="Lọc các tấm đã chỉnh sửa bố trí 2D"
          >
            Đã sửa <span className="mono">{counts.edited}</span>
          </button>
        </div>
      </div>

      <div ref={listContainerRef} className="panel-body sheet-list-scroll">
        {sheets.length === 0 ? (
          <div className="empty-box-compact">
            <p className="empty-title">Chưa có tấm nào</p>
            <p className="empty-hint">
              Kéo thả tệp CNC vào đây, bấm <strong>Mở thư mục</strong> trên đầu trang hoặc chọn từ{' '}
              <strong>Danh sách tệp mẫu</strong>.
            </p>
          </div>
        ) : filteredSheets.length === 0 ? (
          <div className="empty-box-compact">
            <p className="empty-title">Không có tấm phù hợp</p>
            <button
              type="button"
              className="btn-link-inline"
              onClick={() => {
                setSearchQuery('');
                setFilterMode('all');
              }}
            >
              Hiển thị lại tất cả {sheets.length} tấm
            </button>
          </div>
        ) : (
          <ul className="sheet-items-compact">
            {filteredSheets.map((row) => (
              <SheetRowItem
                key={row.id}
                id={row.id}
                name={row.name}
                partsCount={row.partsCount}
                maxX={row.maxX}
                camductErrorCount={row.camductErrorCount}
                isSelected={row.id === selectedId}
                isRebuiltFile={row.isRebuiltFile}
                hasCamductErr={row.hasCamductErr}
                isOverY={row.isOverY}
                isYAutoFixed={row.isYAutoFixed}
                isYBlocking={row.isYBlocking}
                isUnsafe={row.isUnsafe}
                isEdited={row.isEdited}
                isPendingAuto={row.isPendingAuto}
                gapCount={row.gapCount}
                bridgeCount={row.bridgeCount}
                onSelectSheet={onSelectSheet}
                onRemoveSheet={onRemoveSheet}
              />
            ))}
          </ul>
        )}
      </div>

      <div className="left-panel-footer">
        <span>Phím ↑ ↓ đổi tấm</span>
        <span className="mono">
          {selectedPosition > 0 ? `${selectedPosition} của ${sheets.length}` : `${sheets.length} tấm`}
        </span>
      </div>
    </aside>
  );
});
