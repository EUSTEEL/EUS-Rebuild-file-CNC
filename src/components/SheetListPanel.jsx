import { useRef, useState } from 'react';

const SAMPLE_FILES = ['197.CNC', '16617.CNC'];

export function SheetListPanel({
  sheets,
  selectedId,
  onSelectSheet,
  onRemoveSheet,
  onUploadFiles,
  onLoadSample,
  loadingSample,
}) {
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef(null);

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
        <span className="badge">{sheets.length} tấm</span>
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
          <p className="dropzone-title">Kéo thả hoặc chọn file .CNC</p>
          <p className="dropzone-hint">Hỗ trợ nạp nhiều tấm SeYoung cùng lúc</p>
        </div>

        <div className="sample-bar">
          <span className="sample-label">Nạp nhanh file mẫu:</span>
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
              Kéo thả file <code>.CNC</code> vào khung trên hoặc bấm nút nạp nhanh{' '}
              <code>197.CNC</code> / <code>16617.CNC</code>.
            </p>
          </div>
        ) : (
          <ul className="sheet-items">
            {sheets.map((item) => {
              const isSelected = item.id === selectedId;
              const isOverY = item.validation.exceedsMaxY;
              const statusClass = isOverY ? 'status-danger' : 'status-ok';
              const statusText = isOverY ? 'Vượt khổ Y' : 'Đạt';
              const ripX = item.validation.ripCut
                ? `Rip X${item.validation.ripCut.contour.startPoint.x.toFixed(1)}`
                : 'Không có Rip';

              return (
                <li
                  key={item.id}
                  className={`sheet-card ${isSelected ? 'sheet-card-active' : ''}`}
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
                  <div className="sheet-meta">
                    <span>{item.validation.parts.length} chi tiết</span>
                    <span>·</span>
                    <span>{item.validation.holes.length} lỗ</span>
                    <span>·</span>
                    <span>{ripX}</span>
                  </div>
                  <div className="sheet-meta">
                    <span>
                      Max Y: {item.validation.partsBounds.maxY.toFixed(1)} mm
                    </span>
                    <span>·</span>
                    <span>
                      Max X: {item.validation.bounds.maxX.toFixed(1)} mm
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </aside>
  );
}
