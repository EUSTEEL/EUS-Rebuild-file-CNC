import { CNC_GUARDRAILS, REMNANT_MODES } from '../core/index.js';

const COMPACT_MODE_LABELS = {
  original: 'Tệp gốc',
  optimal: 'Tối Ưu',
};

const REMNANT_MODE_OPTIONS = [
  {
    id: REMNANT_MODES.OFF,
    shortLabel: 'Tắt',
    hint: 'Chỉ cắt phôi, không khoanh tôn thừa hay xẻ khung',
  },
  {
    id: REMNANT_MODES.SMART,
    shortLabel: 'Tự động thông minh',
    hint: 'Tự giữ 3 dạng tôn thừa (chữ nhật, đường chéo sạch, trong lỗ 0 mm) & bảo toàn khung chữ L (giữ liền Trái/Dưới, mở khung Trên)',
  },
  {
    id: REMNANT_MODES.REMNANT_ONLY,
    shortLabel: 'Chỉ khoanh tôn thừa',
    hint: 'Chỉ giữ tôn thừa đạt ngưỡng cạnh ngắn × cạnh dài (chữ nhật, đường chéo sạch, trong lỗ), không xẻ khung phế liệu',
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
  remnantTravelMetrics,
  currentRemnantMode,
  hasCustomRemnantRects,
  onSelectRemnantMode,
  onResetCustomRemnantRects,
  selectedMode,
  onSelectMode,
  currentMicroJointEnabled,
  onToggleSheetMicroJoint,
  activeMicroJointCount,
  hasMicroJointOverrides,
  onResetMicroJointOverrides,
  params,
  onChangeParams,
  onOpenWorkshopSettings,
  sheetCount,
  canDownloadSingle,
  canDownloadBatch,
  isExportingBatch,
  onDownloadCnc,
  onDownloadBatchZip,
}) {
  const activeRow = comparison?.comparisonRows?.find((r) => r.id === selectedMode) ?? null;
  const activeRemnantOption =
    REMNANT_MODE_OPTIONS.find((opt) => opt.id === currentRemnantMode) ?? REMNANT_MODE_OPTIONS[0];
  const activeHoleModeOption =
    CNC_GUARDRAILS.HOLE_CUT_MODES.find((m) => m.id === params.holeCutMode) ??
    CNC_GUARDRAILS.HOLE_CUT_MODES[2];
  const dividerCount = validation?.dividers?.length ?? 0;
  const nestedCount = validation?.nestedParts?.length ?? 0;

  return (
    <aside className="panel panel-right" aria-label="Bảng thông số">
      <div className="panel-header">
        <h2>Bảng thông số</h2>
        <button
          type="button"
          className="btn-link-inline"
          onClick={onOpenWorkshopSettings}
        >
          Cài đặt xưởng
        </button>
      </div>

      <div className="panel-body params-list">
        {/* 1. Bảng so sánh 2 dòng: Tệp gốc vs Tối Ưu */}
        <div className="param-section">
          <div className="section-head-row">
            <p className="section-title">So sánh &amp; chọn phương án cắt</p>
          </div>

          {!sheet || !comparison ? (
            <p className="empty-hint">Nạp tệp .CNC để so sánh phương án Tối Ưu với Tệp gốc.</p>
          ) : (
            <>
              <div className="compare-table-wrap">
                <table className="compare-table" aria-label="Bảng so sánh phương án cắt">
                  <thead>
                    <tr>
                      <th className="col-mode">Phương án</th>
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

              {activeRow && (
                <p className="mode-desc-box">
                  <strong>Đang chọn:</strong> {activeRow.label}
                  {activeRow.bridgeCount > 0 && (
                    <> · Cắt nối cầu <strong>{activeRow.bridgeCount}</strong> chỗ</>
                  )}
                </p>
              )}
            </>
          )}
        </div>

        {/* 2. Tôn thừa & Bảo toàn Khung chữ L + Chỉ số riêng Hành trình cắt tôn thừa */}
        <div className="param-section">
          <div className="section-head-row">
            <p className="section-title">Tôn thừa &amp; Bảo toàn Khung chữ L</p>
          </div>

          <div
            className="remnant-mode-grid"
            role="radiogroup"
            aria-label="Chọn chế độ xử lý tôn thừa"
          >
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

          {currentRemnantMode !== REMNANT_MODES.OFF && sheet && remnantPlan && (
            <div className="remnant-summary-box">
              {/* Tôn thừa giữ lại (3 dạng: Chữ nhật / Đường chéo sạch / Trong lỗ 0 mm) */}
              {remnantPlan.polygons.length > 0 ? (
                <>
                  <div className="summary-row">
                    <span>Tôn thừa tái sử dụng:</span>
                    <strong className="text-remnant-ok">
                      {remnantPlan.polygons.length} mảng · {remnantPlan.totalRemnantAreaM2.toFixed(2)} m²
                    </strong>
                  </div>
                  <div className="remnant-rect-list">
                    {remnantPlan.rects.map((r, idx) => (
                      <span key={r.id} className="remnant-rect-chip">
                        Chữ nhật #{idx + 1}: {r.width.toFixed(0)} × {r.height.toFixed(0)} mm
                      </span>
                    ))}
                    {(remnantPlan.diagonalRemnants || []).map((d, idx) => (
                      <span key={d.id} className="remnant-rect-chip">
                        Đường chéo #{idx + 1}: {d.areaM2.toFixed(2)} m² (1 nhát)
                      </span>
                    ))}
                    {(remnantPlan.inHoleRemnants || []).map((h, idx) => (
                      <span key={h.id} className="remnant-rect-chip">
                        Trong lỗ #{idx + 1}: {h.width.toFixed(0)} × {h.height.toFixed(0)} mm (0 mm cắt)
                      </span>
                    ))}
                  </div>
                  {Number.isFinite(remnantPlan.minRemnantClearanceMm) && (
                    <div className="summary-row">
                      <span>Khe an toàn tới phôi:</span>
                      <strong className="text-ok">
                        {remnantPlan.minRemnantClearanceMm.toFixed(1)} mm (Đạt)
                      </strong>
                    </div>
                  )}
                </>
              ) : (
                <div className="summary-row">
                  <span>Tôn thừa tái sử dụng:</span>
                  <span className="text-muted">
                    Không có vùng đạt ≥ {params.remnantMinShortMm} × {params.remnantMinLongMm} mm
                  </span>
                </div>
              )}

              {/* Bảo toàn Khung chữ L */}
              {currentRemnantMode === REMNANT_MODES.SMART && (
                <div className="summary-row">
                  <span>Bảo toàn Khung chữ L:</span>
                  <strong className="text-chop">
                    {remnantPlan.reliefCount > 0
                      ? `${remnantPlan.reliefCount} nhát xẻ (giữ liền Trái/Dưới)`
                      : remnantPlan.isDenseSmallPartGrid
                        ? '0 nhát (giữ nguyên khung lưới nhỏ)'
                        : '0 nhát (khung đã gọn)'}
                  </strong>
                </div>
              )}

              {/* Chỉ số tách riêng: Hành trình cắt tôn thừa */}
              {remnantTravelMetrics && (
                <div className="remnant-travel-card" aria-label="Hành trình cắt tôn thừa">
                  <div className="summary-row">
                    <span>Hành trình cắt tôn thừa:</span>
                    <strong className="text-remnant-ok">
                      +{formatMetersOrMm(remnantTravelMetrics.totalAddedDistance)}
                    </strong>
                  </div>
                  <div className="travel-sub-row">
                    <span>Đường cắt: {formatMetersOrMm(remnantTravelMetrics.cutDistance)}</span>
                    <span>·</span>
                    <span>
                      Không tải thêm: {formatMetersOrMm(remnantTravelMetrics.addedRapidDistance)}
                    </span>
                    <span>·</span>
                    <span>+{remnantTravelMetrics.pierceCount} điểm</span>
                  </div>
                </div>
              )}

              {remnantPlan.rects.length > 0 && (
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

        {/* 3. Tùy chọn đường cắt, lỗ trổ & giữ phôi */}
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

          {/* 3 chế độ cắt cổ trổ & lỗ tyren */}
          <div className="hole-mode-block">
            <span className="hole-mode-label">Thứ tự cắt lỗ trổ:</span>
            <div
              className="hole-mode-grid"
              role="radiogroup"
              aria-label="Chọn chế độ cắt lỗ trổ"
            >
              {CNC_GUARDRAILS.HOLE_CUT_MODES.map((m) => {
                const isActive = params.holeCutMode === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    role="radio"
                    aria-checked={isActive}
                    className={`btn-hole-mode ${isActive ? 'btn-hole-mode-active' : ''}`}
                    title={m.label}
                    onClick={() => onChangeParams({ ...params, holeCutMode: m.id })}
                  >
                    {m.shortLabel}
                  </button>
                );
              })}
            </div>
            <p className="field-note">{activeHoleModeOption.label}</p>
          </div>

          {/* Gap giữ phôi — công tắc riêng cho tệp đang chọn */}
          <label className="toggle-field" htmlFor="param-micro-joint">
            <input
              id="param-micro-joint"
              type="checkbox"
              disabled={!sheet}
              checked={currentMicroJointEnabled}
              onChange={(e) => onToggleSheetMicroJoint?.(e.target.checked)}
            />
            <span>
              Gap giữ phôi cho tệp này ({params.microJointMm} mm · tự lọc X ≤ {params.smallPartMaxXMm} hoặc 2 chiều ≤{' '}
              {params.smallPartBothLtMm})
            </span>
          </label>

          {(currentMicroJointEnabled || activeMicroJointCount > 0 || hasMicroJointOverrides) && sheet && (
            <div className="sub-param-box">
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
                Mẹo: đúp chuột hoặc bấm chuột phải vào chi tiết trên bản vẽ 2D để bật/tắt Gap giữ phôi riêng từng phôi.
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
            <span>Cắt nối cầu (tối đa {params.bridgeMaxDistanceMm} mm · bỏ qua phôi có Gap)</span>
          </label>
        </div>

        {/* 4. Thông số xưởng hiện hành */}
        <div className="param-section workshop-digest-card">
          <div className="section-head-row">
            <p className="section-title">Thông số kích thước xưởng</p>
            <button
              type="button"
              className="btn-secondary btn-sm"
              onClick={onOpenWorkshopSettings}
            >
              Chỉnh cài đặt xưởng
            </button>
          </div>
          <div className="workshop-digest-grid">
            <span>Khổ chuẩn Y: <strong>{params.maxY} mm</strong></span>
            <span>Khổ thực: <strong>{params.actualSheetWidthMm} mm</strong></span>
            <span>Lùi mép Y / X: <strong>{params.edgeSeekOffsetY} / {params.edgeSeekOffsetX} mm</strong></span>
            <span>Ngưỡng tôn thừa: <strong>≥ {params.remnantMinShortMm} × {params.remnantMinLongMm}</strong></span>
            <span>Nhịp khung trên: <strong>{params.topFramePitchMm} mm</strong></span>
            <span>Khe an toàn: <strong>≥ {params.remnantClearanceMm} mm</strong></span>
          </div>
        </div>

        {/* 5. Trạng thái Tấm & Bộ soi lỗi tệp CAMduct */}
        <div className="param-section summary-card">
          <p className="section-title">Trạng thái Tấm &amp; Soi lỗi CAMduct</p>
          {!sheet || !validation ? (
            <p className="empty-hint">Chưa chọn tấm để kiểm tra.</p>
          ) : (
            <div className="summary-rows">
              <div className="summary-row">
                <span>Kiểm tra lỗi CAMduct:</span>
                <strong
                  className={
                    validation.hasCamductErrors ? 'text-danger' : 'text-ok'
                  }
                >
                  {validation.hasCamductErrors
                    ? `Phát hiện ${validation.camductErrors.length} lỗi!`
                    : 'Sạch (0 lỗi)'}
                </strong>
              </div>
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
                  {validation.parts.length} chi tiết
                  {nestedCount > 0 ? ` (${nestedCount} lồng)` : ''} · {validation.holes.length} lỗ
                  {dividerCount > 0 ? ` · ${dividerCount} đường chia` : ''}
                </strong>
              </div>
              {ripCutInfo ? (
                <div className="summary-row">
                  <span>Cắt đứt cuối tấm (trọn vẹn):</span>
                  <strong className="text-accent">
                    X{ripCutInfo.x.toFixed(1)} (Y{ripCutInfo.adjustedStartY.toFixed(1)} → Y
                    {ripCutInfo.adjustedEndY.toFixed(1)})
                  </strong>
                </div>
              ) : (
                <div className="summary-row">
                  <span>Đường cắt đứt cuối tấm:</span>
                  <span>Không phát hiện</span>
                </div>
              )}

              {validation.warnings.length > 0 && (
                <ul className="warning-list">
                  {validation.warnings.map((w, idx) => (
                    <li key={`${w.code}-${idx}`}>{w.message}</li>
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
            disabled={!sheet || !canDownloadSingle}
            onClick={onDownloadCnc}
          >
            {canDownloadSingle
              ? 'Tải tệp .CNC đã tối ưu'
              : 'Chưa có thay đổi so với tệp gốc'}
          </button>

          {sheetCount > 0 && (
            <button
              type="button"
              className="btn-secondary btn-download-full"
              disabled={!canDownloadBatch || isExportingBatch}
              onClick={onDownloadBatchZip}
            >
              {isExportingBatch
                ? 'Đang đóng gói .ZIP...'
                : canDownloadBatch
                  ? `Tải hàng loạt ${sheetCount} tấm (.ZIP)`
                  : 'Chưa có thay đổi để tải .ZIP'}
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
