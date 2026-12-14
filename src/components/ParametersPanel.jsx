import { CNC_GUARDRAILS, REMNANT_MODES } from '../core/index.js';

const COMPACT_MODE_LABELS = {
  original: 'Tệp gốc',
  cluster_zigzag: 'CĐ 1: Gom cụm',
  nearest_part: 'CĐ 2: Gần nhất',
  shortest_free: 'CĐ 3: Ngắn nhất',
};

const REMNANT_MODE_OPTIONS = [
  {
    id: REMNANT_MODES.OFF,
    shortLabel: 'Tắt',
    hint: 'Chỉ cắt phôi, không tách tôn thừa hay băm xương',
  },
  {
    id: REMNANT_MODES.RECTANGLE,
    shortLabel: 'CĐ 1: Khoanh chữ nhật',
    hint: 'Tìm hình chữ nhật trống lớn nhất, chia đoạn tối đa 3000 mm',
  },
  {
    id: REMNANT_MODES.CONTOUR_FOLLOW,
    shortLabel: 'CĐ 2: Bám biên gấp khúc',
    hint: 'Cắt bám sát chi tiết cách ≥ 4 mm để khung rác nhỏ nhất',
  },
  {
    id: REMNANT_MODES.SKELETON_CHOP,
    shortLabel: 'CĐ 3: Băm xương 500mm',
    hint: 'Chia nhỏ dải xương phế liệu theo bước 500 mm ra mép biên',
  },
];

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
  remnantPlan,
  currentRemnantMode,
  hasCustomRemnantRects,
  onSelectRemnantMode,
  onResetCustomRemnantRects,
  selectedMode,
  onSelectMode,
  activeMicroJointCount,
  hasMicroJointOverrides,
  onResetMicroJointOverrides,
  params,
  onChangeParams,
  sheetCount,
  isExportingBatch,
  onDownloadCnc,
  onDownloadBatchZip,
}) {
  const handleNumberChange = (key, minVal = null) => (e) => {
    const val = Number.parseFloat(e.target.value);
    if (Number.isFinite(val)) {
      const clamped = minVal !== null ? Math.max(minVal, val) : val;
      onChangeParams({ ...params, [key]: clamped });
    }
  };

  const activeRow = comparison?.comparisonRows?.find((r) => r.id === selectedMode) ?? null;
  const activeRemnantOption =
    REMNANT_MODE_OPTIONS.find((opt) => opt.id === currentRemnantMode) ?? REMNANT_MODE_OPTIONS[0];
  const effectiveRemnantMode = remnantPlan?.effectiveMode ?? currentRemnantMode;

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
                      <th className="col-mode">Chế độ</th>
                      <th className="col-num">Tổng Không Tải</th>
                      <th className="col-num">Tổng quãng đường</th>
                      <th className="col-num">Số điểm bắt đầu</th>
                      <th className="col-cmp">So Sánh</th>
                    </tr>
                  </thead>
                  <tbody>
                    {comparison.comparisonRows.map((row) => {
                      const isSelected = selectedMode === row.id;
                      const isOriginal = row.id === 'original';
                      const diffPct = row.totalDiffPercent ?? -row.totalReductionPercent;
                      const pctText = isOriginal
                        ? 'Gốc'
                        : `${diffPct > 0 ? '+' : ''}${diffPct.toFixed(1)}%`;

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
                          <td>{formatMetersOrMm(row.metrics.rapidDistance)}</td>
                          <td>{formatMetersOrMm(row.metrics.totalDistance)}</td>
                          <td>{row.metrics.pierceCount}</td>
                          <td
                            className={
                              isOriginal
                                ? 'text-muted'
                                : diffPct < 0
                                  ? 'text-ok'
                                  : diffPct > 0
                                    ? 'text-warn'
                                    : 'text-muted'
                            }
                          >
                            <strong>{pctText}</strong>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {activeRow ? (
                <p className="mode-desc-box">
                  <strong>Đang chọn:</strong> {activeRow.label}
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

        {/* 2. Tôn thừa & Băm xương (3 chế độ) */}
        <div className="param-section">
          <div className="section-head-row">
            <p className="section-title">Tôn thừa &amp; Băm xương phế liệu</p>
            {remnantPlan?.autoActivatedChop && (
              <span className="pill-auto-chop">Tự băm (&lt;100 mm)</span>
            )}
          </div>

          <div className="remnant-mode-grid" role="radiogroup" aria-label="Chọn chế độ tôn thừa và băm xương">
            {REMNANT_MODE_OPTIONS.map((opt) => {
              const isActive = currentRemnantMode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={isActive}
                  className={`btn-remnant-mode ${isActive ? 'btn-remnant-mode-active' : ''}`}
                  title={opt.hint}
                  onClick={() => onSelectRemnantMode(opt.id)}
                >
                  {opt.shortLabel}
                </button>
              );
            })}
          </div>

          <p className="field-note">{activeRemnantOption.hint}</p>

          {currentRemnantMode !== REMNANT_MODES.OFF && (
            <div className="sub-param-box">
              <div className="param-row-2">
                <div className="param-field">
                  <label htmlFor="param-remnant-clearance">
                    Khe an toàn phôi (≥ {CNC_GUARDRAILS.MIN_REMNANT_GAP_MM} mm)
                  </label>
                  <input
                    id="param-remnant-clearance"
                    type="number"
                    step="0.5"
                    min={CNC_GUARDRAILS.MIN_REMNANT_GAP_MM}
                    max="50"
                    value={params.remnantClearanceMm}
                    onChange={handleNumberChange(
                      'remnantClearanceMm',
                      CNC_GUARDRAILS.MIN_REMNANT_GAP_MM,
                    )}
                  />
                </div>

                {effectiveRemnantMode === REMNANT_MODES.SKELETON_CHOP ? (
                  <div className="param-field">
                    <label htmlFor="param-chop-step">Bước băm xương (mm)</label>
                    <input
                      id="param-chop-step"
                      type="number"
                      step="50"
                      min="100"
                      max="1500"
                      value={params.skeletonChopStepMm}
                      onChange={handleNumberChange('skeletonChopStepMm', 100)}
                    />
                  </div>
                ) : (
                  <div className="param-field">
                    <label htmlFor="param-max-seg-len">Chia đoạn tối đa (mm)</label>
                    <input
                      id="param-max-seg-len"
                      type="number"
                      step="100"
                      min="300"
                      max="6000"
                      value={params.remnantMaxSegmentLengthMm}
                      onChange={handleNumberChange('remnantMaxSegmentLengthMm', 300)}
                    />
                  </div>
                )}
              </div>

              {currentRemnantMode === REMNANT_MODES.RECTANGLE && (
                <div className="param-row-2">
                  <div className="param-field">
                    <label htmlFor="param-min-remnant-w">Dài tối thiểu X (mm)</label>
                    <input
                      id="param-min-remnant-w"
                      type="number"
                      step="10"
                      min="40"
                      max="1500"
                      value={params.remnantMinWidthMm}
                      onChange={handleNumberChange('remnantMinWidthMm', 40)}
                    />
                  </div>
                  <div className="param-field">
                    <label htmlFor="param-min-remnant-h">Rộng tối thiểu Y (mm)</label>
                    <input
                      id="param-min-remnant-h"
                      type="number"
                      step="10"
                      min="40"
                      max="1200"
                      value={params.remnantMinHeightMm}
                      onChange={handleNumberChange('remnantMinHeightMm', 40)}
                    />
                  </div>
                </div>
              )}

              {currentRemnantMode === REMNANT_MODES.CONTOUR_FOLLOW && (
                <label className="toggle-field" htmlFor="param-round-corners">
                  <input
                    id="param-round-corners"
                    type="checkbox"
                    checked={params.remnantRoundCorners}
                    onChange={(e) =>
                      onChangeParams({ ...params, remnantRoundCorners: e.target.checked })
                    }
                  />
                  <span>Bo góc nhẹ đường bám biên (giữ an toàn ≥ {params.remnantClearanceMm} mm)</span>
                </label>
              )}

              {currentRemnantMode !== REMNANT_MODES.SKELETON_CHOP && (
                <>
                  <label className="toggle-field" htmlFor="param-auto-chop">
                    <input
                      id="param-auto-chop"
                      type="checkbox"
                      checked={params.autoChopWhenSmall}
                      onChange={(e) =>
                        onChangeParams({ ...params, autoChopWhenSmall: e.target.checked })
                      }
                    />
                    <span>Tự băm xương 500 mm khi vùng dư &lt; 100 mm</span>
                  </label>
                  <label className="toggle-field" htmlFor="param-trim-rip">
                    <input
                      id="param-trim-rip"
                      type="checkbox"
                      checked={params.trimRipCut}
                      onChange={(e) =>
                        onChangeParams({ ...params, trimRipCut: e.target.checked })
                      }
                    />
                    <span>Tự cắt ngắn đường cắt đứt cuối tấm nếu trùng tôn thừa</span>
                  </label>
                </>
              )}

              {/* Tóm tắt kết quả Tôn thừa / Băm xương trên tấm hiện tại */}
              {sheet && remnantPlan && (
                <div className="remnant-summary-box">
                  {remnantPlan.effectiveMode === REMNANT_MODES.SKELETON_CHOP ? (
                    <>
                      <div className="summary-row">
                        <span>Băm xương phế liệu:</span>
                        <strong className="text-chop">
                          {remnantPlan.chopCount} nhát (bước {remnantPlan.chopStepMm} mm)
                        </strong>
                      </div>
                      <div className="summary-row">
                        <span>Khe nhỏ nhất tới phôi:</span>
                        <strong className="text-ok">
                          {Number.isFinite(remnantPlan.minActualClearanceMm)
                            ? `${remnantPlan.minActualClearanceMm.toFixed(1)} mm (Đạt)`
                            : '—'}
                        </strong>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="summary-row">
                        <span>Tôn thừa giữ lại:</span>
                        <strong className="text-remnant-ok">
                          {remnantPlan.polygons.length} mảng · {remnantPlan.totalRemnantAreaM2.toFixed(2)} m²
                        </strong>
                      </div>
                      {remnantPlan.rects.length > 0 && (
                        <div className="remnant-rect-list">
                          {remnantPlan.rects.map((r, idx) => (
                            <span key={r.id} className="remnant-rect-chip">
                              Mảng {idx + 1}: {r.width.toFixed(0)} × {r.height.toFixed(0)} mm
                            </span>
                          ))}
                        </div>
                      )}
                      {remnantPlan.splitLines.length > 0 && (
                        <div className="summary-row">
                          <span>Chia đoạn dễ bê vác:</span>
                          <strong>{remnantPlan.splitLines.length} đường chia</strong>
                        </div>
                      )}
                      <div className="summary-row">
                        <span>Khe nhỏ nhất tới phôi:</span>
                        <strong className="text-ok">
                          {Number.isFinite(remnantPlan.minActualClearanceMm)
                            ? `${remnantPlan.minActualClearanceMm.toFixed(1)} mm (Đạt)`
                            : '—'}
                        </strong>
                      </div>
                      {remnantPlan.ripCutTrim?.wasTrimmed && (
                        <div className="summary-row">
                          <span>Cắt đứt cuối tấm rút ngắn:</span>
                          <strong className="text-accent">
                            {remnantPlan.ripCutTrim.originalSpan.toFixed(1)} →{' '}
                            {remnantPlan.ripCutTrim.remainingSpan.toFixed(1)} mm
                          </strong>
                        </div>
                      )}
                    </>
                  )}

                  {currentRemnantMode === REMNANT_MODES.RECTANGLE &&
                    remnantPlan.rects.length > 0 && (
                      <div className="micro-joint-status">
                        <span>
                          {hasCustomRemnantRects
                            ? 'Đang dùng khung tôn thừa đã kéo chỉnh tay'
                            : 'Kéo 4 cạnh khung xanh trên bản vẽ 2D để chỉnh'}
                        </span>
                        {hasCustomRemnantRects && (
                          <button
                            type="button"
                            className="btn-link-inline"
                            onClick={onResetCustomRemnantRects}
                          >
                            Khôi phục tự động
                          </button>
                        )}
                      </div>
                    )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* 3. Tùy chọn đường cắt & giữ phôi */}
        <div className="param-section">
          <p className="section-title">Tùy chọn đường cắt &amp; giữ phôi</p>

          <label className="toggle-field" htmlFor="param-safe-cut">
            <input
              id="param-safe-cut"
              type="checkbox"
              checked={params.safeCutEnabled}
              onChange={(e) =>
                onChangeParams({ ...params, safeCutEnabled: e.target.checked })
              }
            />
            <span>Cắt An Toàn (tiến đều trục X, không quay lùi qua phôi cũ)</span>
          </label>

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
            <span>Gap giữ phôi (dừng sớm trước khép vòng)</span>
          </label>

          {params.microJointEnabled && (
            <div className="sub-param-box">
              <div className="param-field">
                <label htmlFor="param-gap-mm">Độ rộng Gap giữ phôi (0.5–1.0 mm)</label>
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

              <div className="param-row-2">
                <div className="param-field">
                  <label htmlFor="param-small-x">Tự giữ khi X ≤ (mm)</label>
                  <input
                    id="param-small-x"
                    type="number"
                    step="5"
                    min="0"
                    max="600"
                    value={params.smallPartMaxXMm}
                    onChange={handleNumberChange('smallPartMaxXMm')}
                  />
                </div>
                <div className="param-field">
                  <label htmlFor="param-small-both">Hoặc X &amp; Y cùng &lt; (mm)</label>
                  <input
                    id="param-small-both"
                    type="number"
                    step="10"
                    min="0"
                    max="600"
                    value={params.smallPartBothLtMm}
                    onChange={handleNumberChange('smallPartBothLtMm')}
                  />
                </div>
              </div>

              <div className="micro-joint-status">
                <span>
                  Đang đặt Gap: <strong>{activeMicroJointCount} chi tiết</strong>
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
                Mẹo: đúp chuột hoặc bấm chuột phải vào chi tiết trên bản vẽ 2D để bật/tắt Gap giữ phôi và đặt điểm bắt đầu.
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
            <span>Cắt nối tiếp chi tiết (tự bỏ qua chi tiết đang đặt Gap)</span>
          </label>
        </div>

        {/* 4. Khổ tôn & Đường cắt đứt cuối tấm */}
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

        {/* 5. Trạng thái Tấm */}
        <div className="param-section summary-card">
          <p className="section-title">Trạng thái Tấm</p>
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

        <div className="download-action-group">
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

          {sheetCount > 0 && (
            <button
              type="button"
              className="btn-secondary btn-download-full"
              disabled={!selectedMode || isExportingBatch}
              onClick={onDownloadBatchZip}
            >
              {isExportingBatch
                ? 'Đang đóng gói .ZIP...'
                : `Tải hàng loạt ${sheetCount} tấm (.ZIP)`}
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
