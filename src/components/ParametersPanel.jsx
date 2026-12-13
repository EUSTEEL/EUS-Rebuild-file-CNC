const COMPACT_MODE_LABELS = {
  original: 'Tệp gốc',
  cluster_zigzag: 'CĐ 1: Gom cụm',
  nearest_part: 'CĐ 2: Gần nhất',
  shortest_free: 'CĐ 3: Ngắn nhất',
};

function formatMetersOrMm(mm) {
  if (!Number.isFinite(mm)) return '—';
  if (mm >= 1000) {
    return `${(mm / 1000).toFixed(2)} m`;
  }
  return `${mm.toFixed(0)} mm`;
}

export function ParametersPanel({
  sheet,
  validation,
  ripCutInfo,
  comparison,
  selectedMode,
  onSelectMode,
  activeMicroJointCount,
  hasMicroJointOverrides,
  onResetMicroJointOverrides,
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

  const activeRow = comparison?.comparisonRows?.find((r) => r.id === selectedMode) ?? null;

  return (
    <aside className="panel panel-right" aria-label="Bảng thông số">
      <div className="panel-header">
        <h2>Bảng thông số</h2>
      </div>

      <div className="panel-body params-list">
        {/* 1. Bảng so sánh & Chọn tường minh chế độ cắt */}
        <div className="param-section">
          <div className="section-head-row">
            <p className="section-title">So sánh &amp; chọn chế độ cắt (gốc (0,0) → cuối tấm)</p>
          </div>

          {!sheet || !comparison ? (
            <p className="empty-hint">Nạp tệp .CNC để so sánh 3 chế độ tối ưu với tệp gốc.</p>
          ) : (
            <>
              <div className="compare-table-wrap">
                <table className="compare-table" aria-label="Bảng so sánh chế độ cắt">
                  <thead>
                    <tr>
                      <th>Chế độ</th>
                      <th title="Không tải giữa chi tiết (không tính đoạn cố định về gốc cuối tấm)">
                        Giữa CT
                      </th>
                      <th title="Tổng không tải (gồm cả đoạn cố định về gốc cuối tấm)">
                        Tổng KT
                      </th>
                      <th title="Số lần đục mồi">Mồi</th>
                      <th title="Tỷ lệ giảm không tải giữa chi tiết so với tệp gốc">
                        Giảm
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {comparison.comparisonRows.map((row) => {
                      const isSelected = selectedMode === row.id;
                      const isOriginal = row.id === 'original';
                      const pct = row.interPartRapidReductionPercent;
                      const pctText = isOriginal
                        ? 'Gốc'
                        : `${pct > 0 ? '-' : '+'}${Math.abs(pct).toFixed(1)}%`;

                      return (
                        <tr
                          key={row.id}
                          className={`compare-row ${isSelected ? 'compare-row-selected' : ''}`}
                          onClick={() => onSelectMode(row.id)}
                          role="button"
                          tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              onSelectMode(row.id);
                            }
                          }}
                        >
                          <td className="compare-mode-cell" title={row.label}>
                            <span
                              className={`radio-dot ${isSelected ? 'radio-dot-active' : ''}`}
                              aria-hidden="true"
                            />
                            <span>{COMPACT_MODE_LABELS[row.id] ?? row.shortLabel}</span>
                          </td>
                          <td title="Không tải giữa chi tiết">
                            {formatMetersOrMm(row.metrics.interPartRapidDistance)}
                          </td>
                          <td title="Tổng không tải (gồm về gốc cuối tấm)">
                            {formatMetersOrMm(row.metrics.rapidDistance)}
                          </td>
                          <td>{row.metrics.pierceCount}</td>
                          <td className={pct > 0 ? 'text-ok' : isOriginal ? 'text-muted' : 'text-warn'}>
                            <strong>{pctText}</strong>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <p className="field-note">
                Cột <strong>Giữa CT</strong> là không tải giữa chi tiết (không tính đoạn cố định về gốc cuối tấm); <strong>Tổng KT</strong> đã gồm đoạn về gốc.
              </p>

              {activeRow ? (
                <p className="mode-desc-box">
                  <strong>Đang chọn:</strong> {activeRow.label}
                  <br />
                  Không tải giữa chi tiết:{' '}
                  <strong>{formatMetersOrMm(activeRow.metrics.interPartRapidDistance)}</strong>
                  {activeRow.id !== 'original' && (
                    <> ({`-${activeRow.interPartRapidReductionPercent.toFixed(1)}%`})</>
                  )}
                  {' · '}Tổng đường: <strong>{formatMetersOrMm(activeRow.metrics.totalDistance)}</strong>
                  {activeRow.bridgeCount > 0 && (
                    <> · Nối tiếp <strong>{activeRow.bridgeCount}</strong> chỗ</>
                  )}
                </p>
              ) : (
                <p className="mode-desc-box mode-desc-warn">
                  Chưa chọn chế độ cắt — hãy bấm trực tiếp vào 1 dòng trong bảng trên để áp dụng và tải tệp.
                </p>
              )}
            </>
          )}
        </div>

        {/* 2. Tùy chọn cắt lỗ, chừa cầu giữ phôi, cắt nối tiếp */}
        <div className="param-section">
          <p className="section-title">Tùy chọn đường cắt &amp; giữ phôi</p>

          <label className="toggle-field" htmlFor="param-holes-first">
            <input
              id="param-holes-first"
              type="checkbox"
              checked={params.holesFirst}
              onChange={(e) =>
                onChangeParams({ ...params, holesFirst: e.target.checked })
              }
            />
            <span>Cắt cổ trổ &amp; lỗ tyren trước biên ngoài</span>
          </label>

          <label className="toggle-field" htmlFor="param-micro-joint">
            <input
              id="param-micro-joint"
              type="checkbox"
              checked={params.microJointEnabled}
              onChange={(e) =>
                onChangeParams({ ...params, microJointEnabled: e.target.checked })
              }
            />
            <span>Chừa cầu giữ phôi (dừng sớm trước khép vòng)</span>
          </label>

          {params.microJointEnabled && (
            <div className="sub-param-box">
              <div className="param-row-2">
                <div className="param-field">
                  <label htmlFor="param-gap-mm">Cầu giữ phôi (0.5–1.0 mm)</label>
                  <input
                    id="param-gap-mm"
                    type="number"
                    step="0.1"
                    min="0.5"
                    max="1.0"
                    value={params.microJointMm}
                    onChange={handleNumberChange('microJointMm')}
                  />
                </div>
                <div className="param-field">
                  <label htmlFor="param-small-side">Chi tiết nhỏ ≤ (mm)</label>
                  <input
                    id="param-small-side"
                    type="number"
                    step="10"
                    min="50"
                    max="600"
                    value={params.smallPartMaxSideMm}
                    onChange={handleNumberChange('smallPartMaxSideMm')}
                  />
                </div>
              </div>

              <div className="micro-joint-status">
                <span>
                  Đang chừa cầu: <strong>{activeMicroJointCount} chi tiết</strong>
                </span>
                {hasMicroJointOverrides && (
                  <button
                    type="button"
                    className="btn-link-inline"
                    onClick={onResetMicroJointOverrides}
                  >
                    Đặt lại tự động
                  </button>
                )}
              </div>
              <p className="field-note">
                Mẹo: bấm trực tiếp vào từng chi tiết trên bản vẽ 2D để bật/tắt chừa cầu giữ phôi.
              </p>
            </div>
          )}

          <label className="toggle-field" htmlFor="param-bridge-cut">
            <input
              id="param-bridge-cut"
              type="checkbox"
              checked={params.bridgeCutEnabled}
              onChange={(e) =>
                onChangeParams({ ...params, bridgeCutEnabled: e.target.checked })
              }
            />
            <span>Cắt nối tiếp chi tiết (tự bỏ qua chi tiết đang chừa cầu)</span>
          </label>
        </div>

        {/* 3. Khổ tôn & Đường cắt đứt cuối tấm */}
        <div className="param-section">
          <p className="section-title">Khổ tôn &amp; Đường cắt đứt cuối tấm</p>

          <div className="param-row-2">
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
                Khổ thực (mm) <span className="hint-inline">1203–1206</span>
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

          <div className="param-row-2">
            <div className="param-field">
              <label htmlFor="param-edge-seek">Lùi mép căn tấm Y (mm)</label>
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
            <span>Khóa tọa độ Y ≥ 0 (tránh giới hạn hành trình âm)</span>
          </label>
        </div>

        {/* 4. Kết quả kiểm định tấm */}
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
                <span>Rộng lớn nhất (Y):</span>
                <strong>{validation.partsBounds.maxY.toFixed(1)} mm</strong>
              </div>
              <div className="summary-row">
                <span>Dài toàn tấm (X):</span>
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
                    <span>Cắt đứt cuối tấm gốc:</span>
                    <span>
                      X{ripCutInfo.x.toFixed(1)} (Y
                      {ripCutInfo.originalStartY.toFixed(1)} →{' '}
                      {ripCutInfo.originalEndY.toFixed(1)})
                    </span>
                  </div>
                  <div className="summary-row">
                    <span>Cắt đứt cuối tấm sau bù:</span>
                    <strong className="text-accent">
                      X{ripCutInfo.x.toFixed(1)} (Y
                      {ripCutInfo.adjustedStartY.toFixed(1)} →{' '}
                      {ripCutInfo.adjustedEndY.toFixed(1)})
                    </strong>
                  </div>
                </>
              ) : (
                <div className="summary-row">
                  <span>Đường cắt đứt cuối tấm:</span>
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
          disabled={!sheet || !selectedMode}
          onClick={onDownloadCnc}
        >
          {selectedMode
            ? 'Tải tệp .CNC đã tối ưu'
            : 'Chọn chế độ cắt trước khi tải tệp'}
        </button>

        <div className="guardrail-note">
          <p className="note-title">Quy chuẩn an toàn khi xuất tệp</p>
          <ul>
            <li>Điểm mở cắt chỉ đặt trên đoạn thẳng sạch (≥ 15 mm), tránh rãnh khía nhỏ và cung tròn</li>
            <li>Tọa độ làm tròn đúng 1 chữ số thập phân, tự đưa mỏ về gốc an toàn cuối chương trình</li>
            <li>Chốt phụ chiều dài trục X ≤ 6100 mm</li>
          </ul>
        </div>
      </div>
    </aside>
  );
}
