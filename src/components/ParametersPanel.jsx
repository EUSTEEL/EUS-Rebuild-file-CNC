export function ParametersPanel({
  sheet,
  validation,
  ripCutInfo,
  params,
  onChangeParams,
  onDownloadCnc,
}) {
  const handleNumberChange = (key) => (e) => {
    const val = Number.parseFloat(e.target.value);
    if (Number.isFinite(val)) {
      onChangeParams({ ...params, [key]: val });
    }
  };

  return (
    <aside className="panel panel-right" aria-label="Bảng thông số">
      <div className="panel-header">
        <h2>Bảng thông số</h2>
      </div>

      <div className="panel-body params-list">
        <div className="param-section">
          <p className="section-title">Khổ tôn &amp; Kiểm tra giới hạn</p>

          <div className="param-field">
            <label htmlFor="param-max-y">Khổ tôn chuẩn Y (mm)</label>
            <input
              id="param-max-y"
              type="number"
              step="1"
              min="100"
              max="3000"
              value={params.maxY}
              onChange={handleNumberChange('maxY')}
            />
          </div>

          <div className="param-field">
            <label htmlFor="param-actual-width">
              Khổ tôn thực (mm) <span className="hint-inline">1203–1206</span>
            </label>
            <input
              id="param-actual-width"
              type="number"
              step="0.5"
              min="1200"
              max="1220"
              value={params.actualSheetWidthMm}
              onChange={handleNumberChange('actualSheetWidthMm')}
            />
          </div>
        </div>

        <div className="param-section">
          <p className="section-title">Bù Rip Cut theo Edge Seek</p>

          <div className="param-row-2">
            <div className="param-field">
              <label htmlFor="param-edge-seek">Offset Edge Seek Y (mm)</label>
              <input
                id="param-edge-seek"
                type="number"
                step="0.5"
                min="0"
                max="20"
                value={params.edgeSeekOffsetY}
                onChange={handleNumberChange('edgeSeekOffsetY')}
              />
            </div>

            <div className="param-field">
              <label htmlFor="param-overcut">Cắt lố mỗi đầu (mm)</label>
              <input
                id="param-overcut"
                type="number"
                step="0.5"
                min="0"
                max="10"
                value={params.overcutMm}
                onChange={handleNumberChange('overcutMm')}
              />
            </div>
          </div>

          <label className="toggle-field" htmlFor="param-clamp-y">
            <input
              id="param-clamp-y"
              type="checkbox"
              checked={params.clampYToZero}
              onChange={(e) =>
                onChangeParams({ ...params, clampYToZero: e.target.checked })
              }
            />
            <span>Khóa tọa độ Y &gt;= 0 (tránh soft-limit âm)</span>
          </label>
        </div>

        <div className="param-section summary-card">
          <p className="section-title">Kết quả kiểm định tấm</p>
          {!sheet || !validation ? (
            <p className="empty-hint">Chưa chọn tấm để kiểm tra.</p>
          ) : (
            <div className="summary-rows">
              <div className="summary-row">
                <span>Trạng thái khổ Y:</span>
                <strong
                  className={
                    validation.exceedsMaxY ? 'text-danger' : 'text-ok'
                  }
                >
                  {validation.exceedsMaxY ? 'Vượt khổ Y' : 'Đạt'}
                </strong>
              </div>
              <div className="summary-row">
                <span>Max Y chi tiết:</span>
                <strong>{validation.partsBounds.maxY.toFixed(1)} mm</strong>
              </div>
              <div className="summary-row">
                <span>Max X toàn tấm:</span>
                <strong
                  className={validation.exceedsMaxX ? 'text-warn' : undefined}
                >
                  {validation.bounds.maxX.toFixed(1)} mm (≤ 6100)
                </strong>
              </div>
              <div className="summary-row">
                <span>Chi tiết / Lỗ trong:</span>
                <strong>
                  {validation.parts.length} chi tiết · {validation.holes.length} lỗ
                </strong>
              </div>
              {ripCutInfo ? (
                <>
                  <div className="summary-row">
                    <span>Rip Cut gốc:</span>
                    <span>
                      X{ripCutInfo.x.toFixed(1)} (Y
                      {ripCutInfo.originalStartY.toFixed(1)} →{' '}
                      {ripCutInfo.originalEndY.toFixed(1)})
                    </span>
                  </div>
                  <div className="summary-row">
                    <span>Rip Cut sau bù:</span>
                    <strong className="text-accent">
                      X{ripCutInfo.x.toFixed(1)} (Y
                      {ripCutInfo.adjustedStartY.toFixed(1)} →{' '}
                      {ripCutInfo.adjustedEndY.toFixed(1)})
                    </strong>
                  </div>
                </>
              ) : (
                <div className="summary-row">
                  <span>Rip Cut:</span>
                  <span>Không phát hiện</span>
                </div>
              )}

              {validation.warnings.length > 0 && (
                <ul className="warning-list">
                  {validation.warnings.map((w) => (
                    <li key={w.code}>{w.message}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>

        <button
          type="button"
          className="btn-primary btn-download-full"
          disabled={!sheet}
          onClick={onDownloadCnc}
        >
          Tải file .CNC đã sửa (SeYoung)
        </button>

        <div className="guardrail-note">
          <p className="note-title">Chuẩn xuất SeYoung Đợt 1</p>
          <ul>
            <li>Tọa độ đúng 1 chữ số thập phân (không -0.0)</li>
            <li>Đánh lại N00.., CRLF, kết thúc G00 X0.0 Y0.0 Z0.0 + M03</li>
            <li>Chốt phụ trục X ≤ 6100 mm</li>
          </ul>
        </div>
      </div>
    </aside>
  );
}
