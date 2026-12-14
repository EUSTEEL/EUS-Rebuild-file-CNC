import { REMNANT_MODES } from '../core/index.js';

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
    hint: 'Chỉ cắt phôi, không khoanh tôn thừa hay băm xương',
  },
  {
    id: REMNANT_MODES.RECTANGLE,
    shortLabel: 'CĐ 1: Khoanh chữ nhật',
    hint: 'Tầng 1 khoanh chữ nhật lớn nhất (X ≥ ngưỡng, Y ≥ ngưỡng) · Tầng 2 tự băm xương dải rác 500 mm',
  },
  {
    id: REMNANT_MODES.CONTOUR_FOLLOW,
    shortLabel: 'CĐ 2: Bám biên giãn thực',
    hint: 'Tầng 1 bám sát biên chi tiết ≥ 4 mm (thẳng, chéo, cung tròn) · Tầng 2 tự băm xương dải rác 500 mm',
  },
  {
    id: REMNANT_MODES.SKELETON_CHOP,
    shortLabel: 'CĐ 3: Chỉ băm xương 500mm',
    hint: 'Băm nhỏ toàn bộ dải xương phế liệu từ sát mép chi tiết ra đúng khung biên tôn thực tế',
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
  activeMicroJointCount,
  hasMicroJointOverrides,
  onResetMicroJointOverrides,
  params,
  onChangeParams,
  onOpenWorkshopSettings,
  sheetCount,
  isExportingBatch,
  onDownloadCnc,
  onDownloadBatchZip,
}) {
  const activeRow = comparison?.comparisonRows?.find((r) => r.id === selectedMode) ?? null;
  const activeRemnantOption =
    REMNANT_MODE_OPTIONS.find((opt) => opt.id === currentRemnantMode) ?? REMNANT_MODE_OPTIONS[0];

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
        {/* 1. Bảng so sánh & Chọn tường minh chế độ cắt (chỉ tính chu trình cắt chi tiết) */}
        <div className="param-section">
          <div className="section-head-row">
            <p className="section-title">So sánh &amp; chọn chế độ cắt (chu trình chi tiết)</p>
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
                    <> · Cắt nối cầu <strong>{activeRow.bridgeCount}</strong> chỗ</>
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

        {/* 2. Tôn thừa & Băm xương 2 tầng + Chỉ số riêng Hành trình cắt tôn thừa */}
        <div className="param-section">
          <div className="section-head-row">
            <p className="section-title">Tôn thừa &amp; Băm xương (2 tầng)</p>
            {remnantPlan?.autoFallbackToChopOnly && (
              <span className="pill-auto-chop">Tự băm toàn tấm</span>
            )}
          </div>

          <div
            className="remnant-mode-grid"
            role="radiogroup"
            aria-label="Chọn chế độ tôn thừa và băm xương"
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
              <span>Bo cung tròn góc mượt (giữ khe an toàn ≥ {params.remnantClearanceMm} mm)</span>
            </label>
          )}

          {currentRemnantMode !== REMNANT_MODES.OFF && sheet && remnantPlan && (
            <div className="remnant-summary-box">
              {/* Tầng 1: Khoanh tôn thừa */}
              {remnantPlan.polygons.length > 0 ? (
                <>
                  <div className="summary-row">
                    <span>Tầng 1 — Tôn thừa giữ lại:</span>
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
                  <div className="summary-row">
                    <span>Khe an toàn tới phôi (Tầng 1):</span>
                    <strong className="text-ok">
                      {Number.isFinite(remnantPlan.minRemnantClearanceMm)
                        ? `${remnantPlan.minRemnantClearanceMm.toFixed(1)} mm (Đạt)`
                        : '—'}
                    </strong>
                  </div>
                </>
              ) : (
                <div className="summary-row">
                  <span>Tầng 1 — Tôn thừa giữ lại:</span>
                  <span className="text-muted">
                    Không có vùng đạt X ≥ {params.remnantMinXMm} · Y ≥ {params.remnantMinYMm} mm
                  </span>
                </div>
              )}

              {/* Tầng 2: Băm xương thông minh */}
              <div className="summary-row">
                <span>Tầng 2 — Băm xương ({params.skeletonChopStepMm} mm):</span>
                <strong className="text-chop">
                  {remnantPlan.chopCount} nhát (biên Y{remnantPlan.scanBounds.actualYMin.toFixed(0)} → Y
                  {remnantPlan.scanBounds.actualYMax.toFixed(0)})
                </strong>
              </div>

              {/* Chỉ số tách riêng: Hành trình cắt tôn thừa (không trộn vào bảng % So Sánh) */}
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
            <span>
              Gap giữ phôi ({params.microJointMm} mm · tự lọc X ≤ {params.smallPartMaxXMm} hoặc X &amp; Y &lt;{' '}
              {params.smallPartBothLtMm})
            </span>
          </label>

          {params.microJointEnabled && (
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
            <span>Cắt nối cầu (tối đa {params.bridgeMaxDistanceMm} mm · bỏ qua phôi có Gap)</span>
          </label>
        </div>

        {/* 4. Thông số xưởng hiện hành (chỉnh tập trung trong hộp thoại Cài đặt xưởng) */}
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
            <span>Lùi mép / Lố: <strong>{params.edgeSeekOffsetY} / {params.overcutMm} mm</strong></span>
            <span>Ngưỡng tôn thừa: <strong>Y≥{params.remnantMinYMm} · X≥{params.remnantMinXMm}</strong></span>
            <span>Khe an toàn: <strong>≥ {params.remnantClearanceMm} mm</strong></span>
            <span>Bước băm xương: <strong>{params.skeletonChopStepMm} mm</strong></span>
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
                  {validation.parts.length} chi tiết · {validation.holes.length} lỗ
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
