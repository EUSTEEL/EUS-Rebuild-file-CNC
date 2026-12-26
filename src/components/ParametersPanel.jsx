import { CNC_GUARDRAILS, REMNANT_MODES, getDeletableCamductStrayIds } from '../core/index.js';

const COMPACT_MODE_LABELS = {
  original: 'Tệp gốc',
  optimal: 'Tối Ưu',
};

const REMNANT_MODE_OPTIONS = [
  {
    id: REMNANT_MODES.OFF,
    shortLabel: '1. Tắt',
    hint: 'Chỉ cắt phôi, không khoanh tôn thừa hay xẻ khung',
  },
  {
    id: REMNANT_MODES.RECT_ONLY,
    shortLabel: '2. Chỉ khoanh chữ nhật',
    hint: 'Chỉ giữ mảng tôn thừa chữ nhật đạt ngưỡng & tôn thừa trong lỗ (0 mm cắt), không bám biên chéo hay xẻ khung',
  },
  {
    id: REMNANT_MODES.CONTOUR_EXTEND,
    shortLabel: '3. Khoanh bám biên',
    hint: 'Mở rộng mảng chữ nhật thành hình thang vát chéo hoặc đa giác bậc thang vuông góc sạch cách phôi ≥ 4 mm (không răng cưa) + tôn thừa trong lỗ, không xẻ khung',
  },
  {
    id: REMNANT_MODES.SMART,
    shortLabel: '4. Thông minh',
    hint: 'Tự phối hợp khoanh chữ nhật, khoanh bám biên (vát chéo & bậc thang sạch), tôn thừa trong lỗ, Cầu nối kiêm chẻ xương, xẻ mảng nặng ≥ 0.15 m² & dải đặc dài biên Trên',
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
  activeConfig,
  onUpdateSheetConfig,
  hasCustomRemnantRects,
  onSelectRemnantMode,
  onResetCustomRemnantRects,
  activeMicroJointCount,
  hasMicroJointOverrides,
  onResetMicroJointOverrides,
  activeBridgePartCount = 0,
  hasBridgeCutOverrides = false,
  onResetBridgeCutOverrides,
  hasGeometryEdits = false,
  onResetGeometryToOriginal,
  onDeleteAllStrayCuts,
  params,
  onOpenWorkshopSettings,
  sheetCount,
  canDownloadSingle,
  canDownloadBatch,
  isExportingBatch,
  onDownloadCnc,
  onDownloadBatchZip,
}) {
  const selectedMode = activeConfig?.selectedMode ?? 'optimal';
  const isRebuiltSheet = Boolean(sheet?.isRebuiltFile);
  const currentRemnantMode = activeConfig?.remnantMode ?? params.remnantMode;
  const currentSafeCutEnabled = activeConfig?.safeCutEnabled ?? true;
  const currentHoleCutMode = activeConfig?.holeCutMode ?? 'before';
  const currentBridgeCutEnabled = activeConfig?.bridgeCutEnabled ?? false;
  const currentMicroJointEnabled = activeConfig?.microJointEnabled ?? false;
  const autoPilotStatus = activeConfig?.autoPilotStatus ?? null;
  const autoPilotSummary = activeConfig?.autoPilotSummary ?? null;

  const activeRow = comparison?.comparisonRows?.find((r) => r.id === selectedMode) ?? null;
  const activeRemnantOption =
    REMNANT_MODE_OPTIONS.find((opt) => opt.id === currentRemnantMode) ?? REMNANT_MODE_OPTIONS[0];
  const activeHoleModeOption =
    CNC_GUARDRAILS.HOLE_CUT_MODES.find((m) => m.id === currentHoleCutMode) ??
    CNC_GUARDRAILS.HOLE_CUT_MODES[0];
  const dividerCount = validation?.dividers?.length ?? 0;
  const nestedCount = validation?.nestedParts?.length ?? 0;
  const strayCutIds = validation && !isRebuiltSheet ? getDeletableCamductStrayIds(validation) : [];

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

          {isRebuiltSheet && (
            <p className="autopilot-note-box">
              <strong>Tệp đã tối ưu (_Rebuild.CNC):</strong> Đang khóa ở chế độ chỉ xem mô phỏng (không chạy lại Tối Ưu hay lưu đè trùng).
            </p>
          )}

          {!sheet || !comparison ? (
            <p className="empty-hint">Nạp tệp .CNC để tự động đánh giá 8 tổ hợp cắt và so sánh với Tệp gốc.</p>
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
                    {comparison.comparisonRows
                      .filter((row) => !isRebuiltSheet || row.id === 'original')
                      .map((row) => {
                        const isSelected = selectedMode === row.id;
                        const isOriginal = row.id === 'original';
                        const diffPct = row.totalDiffPercent ?? -row.totalReductionPercent;
                        const pctText = isOriginal
                          ? isRebuiltSheet
                            ? 'Đã tối ưu'
                            : 'Gốc'
                          : `${diffPct > 0 ? '+' : ''}${diffPct.toFixed(1)}%`;

                        return (
                          <tr
                            key={row.id}
                            className={`compare-row ${isSelected ? 'compare-row-selected' : ''}`}
                            onClick={() => {
                              if (isRebuiltSheet) return;
                              onUpdateSheetConfig?.({ selectedMode: row.id });
                            }}
                            role="button"
                            tabIndex={isRebuiltSheet ? -1 : 0}
                            onKeyDown={(e) => {
                              if (isRebuiltSheet) return;
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                onUpdateSheetConfig?.({ selectedMode: row.id });
                              }
                            }}
                          >
                            <td className="compare-mode-cell" title={row.label}>
                              <span
                                className={`radio-dot ${isSelected ? 'radio-dot-active' : ''}`}
                                aria-hidden="true"
                              />
                              <span>
                                {isRebuiltSheet && isOriginal
                                  ? 'Đã tối ưu (chỉ xem)'
                                  : COMPACT_MODE_LABELS[row.id] ?? row.shortLabel}
                              </span>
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

              {activeRow && !isRebuiltSheet && (
                <p className="mode-desc-box">
                  <strong>Đang chọn:</strong> {activeRow.label}
                  {activeRow.bridgeCount > 0 && (
                    <> · Cắt nối cầu <strong>{activeRow.bridgeCount}</strong> chỗ</>
                  )}
                </p>
              )}

              {autoPilotStatus === 'pending' && (
                <p className="autopilot-note-box">
                  Đang tự động đánh giá 8 tổ hợp cắt cho tệp này...
                </p>
              )}

              {autoPilotStatus === 'done' && autoPilotSummary && (
                <p
                  className={`autopilot-note-box ${
                    !currentSafeCutEnabled ? 'autopilot-note-unsafe' : ''
                  }`}
                >
                  {!currentSafeCutEnabled ? (
                    <>
                      <strong>⚠ Tự động tắt Cắt An Toàn</strong> (giảm thêm{' '}
                      <strong>{autoPilotSummary.unsafeExtraGainPct.toFixed(1)}%</strong> ≥{' '}
                      {autoPilotSummary.unsafeMinExtraGainPct}% so với bật An Toàn) · Lỗ{' '}
                      {currentHoleCutMode === 'after' ? 'Sau' : 'Trước'}
                      {currentBridgeCutEnabled ? ' · Cắt nối cầu' : ''}
                      {currentMicroJointEnabled ? ' · Tự bật Gap' : ''}
                    </>
                  ) : (
                    <>
                      <strong>Tự động chọn tối ưu (8 tổ hợp):</strong> Cắt An Toàn · Lỗ{' '}
                      {currentHoleCutMode === 'after' ? 'Sau' : 'Trước'}
                      {currentBridgeCutEnabled ? ' · Cắt nối cầu' : ''}
                      {currentMicroJointEnabled ? ' · Tự bật Gap' : ''}
                    </>
                  )}
                </p>
              )}

              {autoPilotStatus === 'manual' && (
                <p
                  className={`autopilot-note-box ${
                    !currentSafeCutEnabled ? 'autopilot-note-unsafe' : ''
                  }`}
                >
                  {!currentSafeCutEnabled ? (
                    <>
                      <strong>⚠ Đang tắt Cắt An Toàn</strong> (tùy chỉnh riêng cho tệp này)
                    </>
                  ) : (
                    <>Đang dùng tùy chọn chỉnh tay riêng cho tệp này.</>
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
                  disabled={isRebuiltSheet}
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
              {/* Tôn thừa giữ lại (Chữ nhật / Bám biên sạch / Đường chéo / Trong lỗ 0 mm) */}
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
                    {(remnantPlan.extendedPolygons || []).map((ext, idx) => (
                      <span key={ext.id} className="remnant-rect-chip">
                        Bám biên #{idx + 1}: {ext.areaM2.toFixed(2)} m²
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
              {currentRemnantMode === REMNANT_MODES.SMART && (() => {
                const skelCount =
                  selectedMode === 'optimal'
                    ? (comparison?.optimized?.bridges || []).filter(
                        (b) => b.bridgeKind === 'skeleton_split',
                      ).length
                    : 0;
                let reliefSummary;
                if (remnantPlan.reliefCount > 0 && skelCount > 0) {
                  reliefSummary = `${remnantPlan.reliefCount} nhát xẻ · ${skelCount} cầu chẻ xương`;
                } else if (remnantPlan.reliefCount > 0) {
                  reliefSummary = `${remnantPlan.reliefCount} nhát xẻ (giữ liền Trái/Dưới)`;
                } else if (skelCount > 0) {
                  reliefSummary = `0 nhát xẻ · ${skelCount} cầu chẻ xương`;
                } else if (remnantPlan.isDenseSmallPartGrid) {
                  reliefSummary = '0 nhát (giữ nguyên khung lưới nhỏ)';
                } else {
                  reliefSummary = '0 nhát (khung đã gọn)';
                }
                return (
                  <div className="summary-row">
                    <span>Bảo toàn Khung chữ L:</span>
                    <strong className="text-chop">{reliefSummary}</strong>
                  </div>
                );
              })()}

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

        {/* 3. Tùy chọn đường cắt, lỗ trổ & giữ phôi (lưu độc lập theo từng tệp) */}
        <div className="param-section">
          <p className="section-title">Tùy chọn đường cắt &amp; giữ phôi (riêng tệp này)</p>

          <label className="toggle-field" htmlFor="param-safe-cut">
            <input
              id="param-safe-cut"
              type="checkbox"
              disabled={!sheet || isRebuiltSheet}
              checked={currentSafeCutEnabled}
              onChange={(e) =>
                onUpdateSheetConfig?.({ safeCutEnabled: e.target.checked })
              }
            />
            <span>Cắt An Toàn (tiến đều trục X, không quay lùi qua phôi cũ)</span>
          </label>

          {/* 2 chế độ cắt cổ trổ & lỗ tyren: Trước | Sau */}
          <div className="hole-mode-block">
            <span className="hole-mode-label">Thứ tự cắt lỗ trổ:</span>
            <div
              className="hole-mode-grid"
              role="radiogroup"
              aria-label="Chọn chế độ cắt lỗ trổ"
            >
              {CNC_GUARDRAILS.HOLE_CUT_MODES.map((m) => {
                const isActive = currentHoleCutMode === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    role="radio"
                    aria-checked={isActive}
                    disabled={!sheet || isRebuiltSheet}
                    className={`btn-hole-mode ${isActive ? 'btn-hole-mode-active' : ''}`}
                    title={m.label}
                    onClick={() => onUpdateSheetConfig?.({ holeCutMode: m.id })}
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
              disabled={!sheet || isRebuiltSheet}
              checked={currentMicroJointEnabled}
              onChange={(e) =>
                onUpdateSheetConfig?.({ microJointEnabled: e.target.checked })
              }
            />
            <span>
              Gap giữ phôi cho tệp này ({params.microJointMm} mm · tự lọc X ≤ {params.smallPartMaxXMm} hoặc 2 chiều ≤{' '}
              {params.smallPartBothLtMm})
            </span>
          </label>

          {(currentMicroJointEnabled || activeMicroJointCount > 0 || hasMicroJointOverrides) && sheet && !isRebuiltSheet && (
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
              disabled={!sheet || isRebuiltSheet}
              checked={currentBridgeCutEnabled}
              onChange={(e) =>
                onUpdateSheetConfig?.({ bridgeCutEnabled: e.target.checked })
              }
            />
            <span>
              Cắt nối cầu (thường ≤ {params.bridgeMaxDistanceMm} mm · chẻ xương ≤{' '}
              {params.skeletonBridgeMaxDistanceMm} mm · bỏ qua phôi có Gap)
            </span>
          </label>

          {hasBridgeCutOverrides && sheet && !isRebuiltSheet && (
            <div className="sub-param-box">
              <div className="micro-joint-status">
                <span>
                  Tùy chỉnh Cắt nối cầu: <strong>{activeBridgePartCount} chi tiết</strong>
                </span>
                <button
                  type="button"
                  className="btn-link-inline"
                  onClick={onResetBridgeCutOverrides}
                >
                  Đặt lại tự động
                </button>
              </div>
              <p className="field-note">
                Có thể bật/tắt Cắt nối cầu cho từng phôi bằng chuột phải hoặc chọn nhiều phôi trong Chỉnh sửa 2D.
              </p>
            </div>
          )}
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
            <span>Cầu nối chẻ xương: <strong>≤ {params.skeletonBridgeMaxDistanceMm} mm</strong></span>
            <span>Ngưỡng tắt AT: <strong>≥ {params.autoPilotUnsafeMinGainPct}%</strong></span>
          </div>
        </div>

        {/* 5. Trạng thái Tấm & Bộ soi lỗi tệp CAMduct */}
        <div className="param-section summary-card">
          <p className="section-title">Trạng thái Tấm &amp; Soi lỗi CAMduct</p>
          {!sheet || !validation ? (
            <p className="empty-hint">Chưa chọn tấm để kiểm tra.</p>
          ) : (
            <div className="summary-rows">
              {hasGeometryEdits && !isRebuiltSheet && (
                <div className="summary-row">
                  <span>Bố trí 2D:</span>
                  <div className="micro-joint-status">
                    <strong className="text-accent">Đã chỉnh tay</strong>
                    <button
                      type="button"
                      className="btn-link-inline"
                      onClick={onResetGeometryToOriginal}
                    >
                      Khôi phục bố trí gốc
                    </button>
                  </div>
                </div>
              )}
              <div className="summary-row">
                <span>Kiểm tra lỗi CAMduct:</span>
                <strong
                  className={
                    validation.hasCamductErrors ? 'text-danger' : 'text-ok'
                  }
                >
                  {isRebuiltSheet
                    ? 'Đã hậu kỳ (bỏ qua soi CAMduct)'
                    : validation.hasCamductErrors
                      ? `Phát hiện ${validation.camductErrors.length} lỗi!`
                      : 'Sạch (0 lỗi)'}
                </strong>
              </div>
              {strayCutIds.length > 0 && !isRebuiltSheet && (
                <div className="summary-row">
                  <span>Dọn nét cắt lạ:</span>
                  <button
                    type="button"
                    className="btn-danger-outline btn-xs"
                    onClick={onDeleteAllStrayCuts}
                  >
                    Xóa nhanh {strayCutIds.length} nét cắt lạ
                  </button>
                </div>
              )}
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
