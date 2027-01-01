import { memo, useMemo, useState } from 'react';
import {
  CNC_GUARDRAILS,
  REMNANT_MODES,
  evaluateSheetYOverflowStatus,
  getDeletableCamductStrayIds,
} from '../core/index.js';
import { IconSettings, IconWarning } from './UiIcons.jsx';

const COMPACT_MODE_LABELS = {
  original: 'Tệp gốc',
  optimal: 'Tối ưu',
};

export const REMNANT_MODE_OPTIONS = [
  {
    id: REMNANT_MODES.SMART,
    shortLabel: 'Thông minh',
    hint: 'Tự động khoanh tôn thừa đạt ngưỡng và xẻ các mảng phế liệu lớn gây khó dọn phôi',
  },
  {
    id: REMNANT_MODES.OFF,
    shortLabel: 'Tắt',
    hint: 'Chỉ cắt phôi, không khoanh tôn thừa hay xẻ khung',
  },
];

function formatMetersOrMm(mm) {
  if (!Number.isFinite(mm)) return '—';
  if (mm >= 1000) {
    return `${(mm / 1000).toFixed(2)} m`;
  }
  return `${mm.toFixed(0)} mm`;
}

export const ParametersPanel = memo(function ParametersPanel({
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
}) {
  const [activeTab, setActiveTab] = useState('cut'); // 'cut' | 'inspect'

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
  const dividerCount = validation?.dividers?.length ?? 0;
  const nestedCount = validation?.nestedParts?.length ?? 0;
  const strayCutIds = useMemo(
    () => (validation && !isRebuiltSheet ? getDeletableCamductStrayIds(validation) : []),
    [validation, isRebuiltSheet],
  );
  const errorCount = !isRebuiltSheet ? (validation?.camductErrors?.length ?? 0) : 0;
  const yOverflowStatus = useMemo(
    () =>
      sheet?.yOverflowStatus ??
      (sheet && validation
        ? evaluateSheetYOverflowStatus({ ...sheet, validation }, { maxY: params.maxY })
        : null),
    [sheet, validation, params.maxY],
  );
  const hasInspectAlert = errorCount > 0 || Boolean(yOverflowStatus?.isBlocking);
  const hasFixedYAlert = !hasInspectAlert && Boolean(yOverflowStatus?.showFixedBadge);
  const activeBridgeCount = activeRow?.bridgeCount ?? 0;

  return (
    <aside className="panel panel-right" aria-label="Bảng thông số">
      <div className="right-panel-tabs" role="tablist" aria-label="Nhóm thông số tấm">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'cut'}
          className={`right-tab-btn ${activeTab === 'cut' ? 'right-tab-btn-active' : ''}`}
          onClick={() => setActiveTab('cut')}
        >
          <span>Cắt và tôn thừa</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'inspect'}
          className={`right-tab-btn ${activeTab === 'inspect' ? 'right-tab-btn-active' : ''}`}
          onClick={() => setActiveTab('inspect')}
        >
          <span>Kiểm tra tấm</span>
          {sheet && validation ? (
            <span
              className={`tab-status-pill ${
                hasInspectAlert
                  ? 'tab-status-pill-danger'
                  : hasFixedYAlert
                    ? 'tab-status-pill-fixed'
                    : 'tab-status-pill-ok'
              }`}
            >
              {errorCount > 0
                ? `${errorCount} lỗi`
                : yOverflowStatus?.isBlocking
                  ? 'Vượt khổ Y'
                  : yOverflowStatus?.showFixedBadge
                    ? 'Đã Fix'
                    : '0 lỗi'}
            </span>
          ) : null}
        </button>
      </div>

      {activeTab === 'cut' ? (
        <div className="panel-body params-tab-cut">
          {/* 1. So sánh phương án cắt */}
          <section className="param-card">
            <div className="param-card-head">
              <p className="section-title-cap">So sánh phương án cắt</p>
              {!isRebuiltSheet && autoPilotStatus === 'done' && (
                <span className="head-tag-ok mono">8 tổ hợp</span>
              )}
              {!isRebuiltSheet && autoPilotStatus === 'manual' && (
                <span className="head-tag-muted">Chỉnh tay</span>
              )}
              {!isRebuiltSheet && autoPilotStatus === 'pending' && (
                <span className="head-tag-pending">Đang tính...</span>
              )}
            </div>

            {isRebuiltSheet && (
              <p className="compact-note-box">
                <strong>Tệp đã tối ưu:</strong> Đang khóa ở chế độ chỉ xem mô phỏng, không tối ưu
                lại hay lưu đè trùng.
              </p>
            )}

            {!sheet || !comparison ? (
              <p className="empty-hint-compact">
                Nạp tệp CNC để tự động đánh giá 8 tổ hợp cắt và so sánh với tệp gốc.
              </p>
            ) : (
              <>
                <div className="cmp-grid-head">
                  <span>Phương án</span>
                  <span>Không tải</span>
                  <span>Tổng đường</span>
                  <span>Mồi</span>
                  <span>Hiệu quả</span>
                </div>

                <div className="cmp-rows-stack" role="radiogroup" aria-label="Chọn phương án cắt">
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
                        <button
                          key={row.id}
                          type="button"
                          role="radio"
                          aria-checked={isSelected}
                          disabled={isRebuiltSheet}
                          className={`cmp-kpi-row ${isSelected ? 'cmp-kpi-row-selected' : ''}`}
                          onClick={() => {
                            if (isRebuiltSheet) return;
                            onUpdateSheetConfig?.({ selectedMode: row.id });
                          }}
                        >
                          <span className="cmp-kpi-mode">
                            <span
                              className={`radio-dot ${isSelected ? 'radio-dot-active' : ''}`}
                              aria-hidden="true"
                            />
                            <span>
                              {isRebuiltSheet && isOriginal
                                ? 'Đã tối ưu'
                                : COMPACT_MODE_LABELS[row.id] ?? row.shortLabel}
                            </span>
                          </span>
                          <span className="mono">{formatMetersOrMm(row.metrics.rapidDistance)}</span>
                          <span className="mono">{formatMetersOrMm(row.metrics.totalDistance)}</span>
                          <span className="mono">{row.metrics.pierceCount}</span>
                          <span className="cmp-kpi-gain">
                            {isOriginal ? (
                              <span className="text-muted">{pctText}</span>
                            ) : (
                              <span
                                className={`gain-pill mono ${
                                  diffPct < 0
                                    ? 'gain-pill-ok'
                                    : diffPct > 0
                                      ? 'gain-pill-warn'
                                      : 'gain-pill-neutral'
                                }`}
                              >
                                {pctText}
                              </span>
                            )}
                          </span>
                        </button>
                      );
                    })}
                </div>

                {!isRebuiltSheet && !currentSafeCutEnabled ? (
                  <div className="compact-alert-warn">
                    <IconWarning className="ui-icon-sm alert-icon-warn" />
                    <div>
                      <strong>
                        {autoPilotStatus === 'done'
                          ? 'Tự tắt Cắt an toàn'
                          : 'Đang tắt Cắt an toàn'}
                      </strong>
                      {autoPilotStatus === 'done' && autoPilotSummary ? (
                        <>
                          {' '}
                          · giảm thêm{' '}
                          <strong className="mono">
                            {autoPilotSummary.unsafeExtraGainPct.toFixed(1)}%
                          </strong>{' '}
                          (ngưỡng {autoPilotSummary.unsafeMinExtraGainPct}%). Kiểm tra va chạm trước
                          khi cắt.
                        </>
                      ) : (
                        <> · tùy chỉnh riêng cho tấm này. Kiểm tra va chạm đầu cắt.</>
                      )}
                    </div>
                  </div>
                ) : !isRebuiltSheet && activeBridgeCount > 0 ? (
                  <div className="compact-meta-line">
                    <span>
                      Nối cầu <strong className="mono">{activeBridgeCount}</strong> chỗ · Lỗ cắt{' '}
                      <strong>{currentHoleCutMode === 'after' ? 'Sau' : 'Trước'}</strong>
                    </span>
                    {currentMicroJointEnabled && (
                      <span className="meta-tag-gap">Có Gap giữ phôi</span>
                    )}
                  </div>
                ) : null}
              </>
            )}
          </section>

          {/* 2. Tôn thừa và khung chữ L */}
          <section className="param-card">
            <div className="param-card-head">
              <p className="section-title-cap">Tôn thừa và khung chữ L</p>
              {hasCustomRemnantRects && sheet && !isRebuiltSheet && (
                <button
                  type="button"
                  className="btn-link-inline"
                  onClick={onResetCustomRemnantRects}
                >
                  Khôi phục tự động
                </button>
              )}
            </div>

            <div
              className="remnant-mode-grid"
              role="radiogroup"
              aria-label="Chọn chế độ xử lý tôn thừa"
            >
              {REMNANT_MODE_OPTIONS.map((opt) => {
                const isActive =
                  opt.id === REMNANT_MODES.SMART
                    ? currentRemnantMode !== REMNANT_MODES.OFF
                    : currentRemnantMode === REMNANT_MODES.OFF;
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

            {currentRemnantMode !== REMNANT_MODES.OFF && sheet && remnantPlan ? (
              <div className="remnant-summary-compact">
                {remnantPlan.polygons.length > 0 ? (
                  <>
                    <div className="summary-row">
                      <span>Tôn thừa thu hồi</span>
                      <strong className="text-remnant-ok mono">
                        {remnantPlan.polygons.length} mảng ·{' '}
                        {remnantPlan.totalRemnantAreaM2.toFixed(2)} m²
                      </strong>
                    </div>

                    <div className="remnant-rect-list-compact">
                      {remnantPlan.rects.map((r, idx) => (
                        <span key={r.id} className="remnant-rect-chip mono">
                          Chữ nhật {idx + 1}: {r.width.toFixed(0)} × {r.height.toFixed(0)}
                        </span>
                      ))}
                      {(remnantPlan.extendedPolygons || []).map((ext, idx) => (
                        <span key={ext.id} className="remnant-rect-chip mono">
                          Bám biên {idx + 1}: {ext.areaM2.toFixed(2)} m²
                        </span>
                      ))}
                      {(remnantPlan.diagonalRemnants || []).map((d, idx) => (
                        <span key={d.id} className="remnant-rect-chip mono">
                          Chéo {idx + 1}: {d.areaM2.toFixed(2)} m²
                        </span>
                      ))}
                      {(remnantPlan.inHoleRemnants || []).map((h, idx) => (
                        <span key={h.id} className="remnant-rect-chip mono">
                          Trong lỗ {idx + 1}: {h.width.toFixed(0)} × {h.height.toFixed(0)}
                        </span>
                      ))}
                    </div>

                    {Number.isFinite(remnantPlan.minRemnantClearanceMm) && (
                      <div className="summary-row">
                        <span>Khe an toàn tới phôi</span>
                        <strong className="text-ok mono">
                          {remnantPlan.minRemnantClearanceMm.toFixed(1)} mm (Đạt)
                        </strong>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="summary-row">
                    <span>Tôn thừa thu hồi</span>
                    <span className="text-muted mono">
                      Chưa đạt ≥ {params.remnantMinShortMm} × {params.remnantMinLongMm}
                    </span>
                  </div>
                )}

                {currentRemnantMode === REMNANT_MODES.SMART &&
                  (() => {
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
                      reliefSummary = `${remnantPlan.reliefCount} nhát xẻ khung`;
                    } else if (skelCount > 0) {
                      reliefSummary = `${skelCount} cầu chẻ xương`;
                    } else if (remnantPlan.isDenseSmallPartGrid) {
                      reliefSummary = '0 nhát (giữ khung lưới nhỏ)';
                    } else {
                      reliefSummary = '0 nhát (khung đã gọn)';
                    }
                    return (
                      <div className="summary-row">
                        <span>Bảo toàn khung chữ L</span>
                        <strong className="text-chop">{reliefSummary}</strong>
                      </div>
                    );
                  })()}

                {remnantTravelMetrics && (
                  <div className="remnant-travel-strip" aria-label="Hành trình cắt tôn thừa">
                    <div className="summary-row">
                      <span>Hành trình cắt tôn thừa</span>
                      <strong className="text-remnant-ok mono">
                        +{formatMetersOrMm(remnantTravelMetrics.totalAddedDistance)}
                      </strong>
                    </div>
                    <div className="travel-sub-row mono">
                      <span>Cắt: {formatMetersOrMm(remnantTravelMetrics.cutDistance)}</span>
                      <span>
                        Không tải: {formatMetersOrMm(remnantTravelMetrics.addedRapidDistance)}
                      </span>
                      <span>+{remnantTravelMetrics.pierceCount} điểm</span>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <p className="empty-hint-compact">
                {currentRemnantMode === REMNANT_MODES.OFF
                  ? 'Chỉ cắt phôi, không khoanh tôn thừa hay xẻ khung.'
                  : 'Nạp tệp CNC để tính vùng tôn thừa thu hồi và khung chữ L.'}
              </p>
            )}
          </section>

          {/* 3. Tùy chọn riêng tấm này */}
          <section className="param-card">
            <div className="param-card-head">
              <p className="section-title-cap">Tùy chọn riêng tấm này</p>
            </div>

            <div className="opt-switch-list">
              <div className="opt-switch-row">
                <div className="opt-switch-info">
                  <span className="opt-switch-label">Cắt an toàn</span>
                  <span className="opt-switch-sub">
                    Tiến đều trục X, không bay qua phôi đã cắt
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={currentSafeCutEnabled}
                  aria-label="Cắt an toàn"
                  disabled={!sheet || isRebuiltSheet}
                  className={`ui-switch ${
                    currentSafeCutEnabled ? 'ui-switch-on' : 'ui-switch-warn'
                  }`}
                  onClick={() =>
                    onUpdateSheetConfig?.({ safeCutEnabled: !currentSafeCutEnabled })
                  }
                />
              </div>

              <div className="opt-switch-row">
                <div className="opt-switch-info">
                  <span className="opt-switch-label">Thứ tự lỗ trổ</span>
                  <span className="opt-switch-sub">Cổ trổ và lỗ ty bên trong chi tiết</span>
                </div>
                <div
                  className="seg-hole-compact"
                  role="radiogroup"
                  aria-label="Chọn thứ tự cắt lỗ trổ"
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
                        className={`seg-hole-btn ${isActive ? 'seg-hole-btn-active' : ''}`}
                        title={m.label}
                        onClick={() => onUpdateSheetConfig?.({ holeCutMode: m.id })}
                      >
                        {m.shortLabel}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="opt-switch-row">
                <div className="opt-switch-info">
                  <span className="opt-switch-label">
                    Gap giữ phôi{' '}
                    {sheet && !isRebuiltSheet && activeMicroJointCount > 0 && (
                      <strong className="opt-count-tag mono">{activeMicroJointCount} phôi</strong>
                    )}
                  </span>
                  <span className="opt-switch-sub">
                    <span className="mono">{params.microJointMm} mm</span> · đúp chuột chi tiết để
                    chỉnh riêng
                    {hasMicroJointOverrides && sheet && !isRebuiltSheet && (
                      <>
                        {' · '}
                        <button
                          type="button"
                          className="btn-link-inline"
                          onClick={onResetMicroJointOverrides}
                        >
                          Đặt lại
                        </button>
                      </>
                    )}
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={currentMicroJointEnabled}
                  aria-label="Gap giữ phôi"
                  disabled={!sheet || isRebuiltSheet}
                  className={`ui-switch ${currentMicroJointEnabled ? 'ui-switch-on' : ''}`}
                  onClick={() =>
                    onUpdateSheetConfig?.({ microJointEnabled: !currentMicroJointEnabled })
                  }
                />
              </div>

              <div className="opt-switch-row">
                <div className="opt-switch-info">
                  <span className="opt-switch-label">
                    Cắt nối cầu{' '}
                    {sheet && !isRebuiltSheet && activeBridgeCount > 0 && (
                      <strong className="opt-count-ok mono">{activeBridgeCount} chỗ</strong>
                    )}
                  </span>
                  <span className="opt-switch-sub">
                    Thường ≤ <span className="mono">{params.bridgeMaxDistanceMm}</span> · chẻ xương
                    ≤ <span className="mono">{params.skeletonBridgeMaxDistanceMm}</span> mm
                    {hasBridgeCutOverrides && sheet && !isRebuiltSheet && (
                      <>
                        {' · '}
                        <button
                          type="button"
                          className="btn-link-inline"
                          onClick={onResetBridgeCutOverrides}
                        >
                          Đặt lại ({activeBridgePartCount})
                        </button>
                      </>
                    )}
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={currentBridgeCutEnabled}
                  aria-label="Cắt nối cầu"
                  disabled={!sheet || isRebuiltSheet}
                  className={`ui-switch ${currentBridgeCutEnabled ? 'ui-switch-on' : ''}`}
                  onClick={() =>
                    onUpdateSheetConfig?.({ bridgeCutEnabled: !currentBridgeCutEnabled })
                  }
                />
              </div>
            </div>
          </section>

          {/* Dải chân tóm tắt khổ xưởng 1 dòng */}
          <div className="workshop-mini-strip mono" title="Bấm Cài đặt xưởng trên đầu trang để sửa">
            <span>
              Khổ thực <strong>{params.actualSheetWidthMm} mm</strong>
            </span>
            <span>
              Lùi mép <strong>{params.edgeSeekOffsetY} mm</strong>
            </span>
            <span>
              Gap <strong>{params.microJointMm} mm</strong>
            </span>
          </div>
        </div>
      ) : (
        <div className="panel-body params-tab-inspect">
          {/* Tab 2: Kiểm tra lỗi bản vẽ và trạng thái khổ tấm */}
          <section className="param-card">
            <div className="param-card-head">
              <p className="section-title-cap">Kiểm tra lỗi bản vẽ và khổ tấm</p>
            </div>

            {!sheet || !validation ? (
              <p className="empty-hint-compact">Chưa chọn tấm để kiểm tra.</p>
            ) : (
              <div className="summary-rows">
                {hasGeometryEdits && !isRebuiltSheet && (
                  <div className="summary-row">
                    <span>Bố trí 2D</span>
                    <div className="inline-action-pair">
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
                  <span>Kiểm tra lỗi bản vẽ</span>
                  <strong className={validation.hasCamductErrors ? 'text-danger' : 'text-ok'}>
                    {isRebuiltSheet
                      ? 'Đã hậu kỳ (chỉ xem)'
                      : validation.hasCamductErrors
                        ? `Phát hiện ${validation.camductErrors.length} lỗi`
                        : 'Sạch (0 lỗi)'}
                  </strong>
                </div>

                {strayCutIds.length > 0 && !isRebuiltSheet && (
                  <div className="summary-row">
                    <span>Dọn nét cắt lạ</span>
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
                  <span>Trạng thái khổ Y</span>
                  <div className="inline-action-pair">
                    {yOverflowStatus?.showOverYBadge ? (
                      <>
                        <span className="s-badge s-badge-danger">Vượt khổ Y</span>
                        {yOverflowStatus.showFixedBadge ? (
                          <span className="s-badge s-badge-fixed">Đã Fix</span>
                        ) : null}
                      </>
                    ) : (
                      <strong className="text-ok">Đạt</strong>
                    )}
                  </div>
                </div>

                {sheet.yAutoFix?.originalOverflow && !isRebuiltSheet && (
                  <div
                    className={`y-autofix-box ${
                      yOverflowStatus?.showFixedBadge ? 'y-autofix-box-ok' : 'y-autofix-box-danger'
                    }`}
                  >
                    <div className="y-autofix-row mono">
                      <span>Tệp gốc:</span>
                      <strong>
                        Y {sheet.yAutoFix.beforeMinY.toFixed(1)} → {sheet.yAutoFix.beforeMaxY.toFixed(1)}{' '}
                        mm (rộng {sheet.yAutoFix.spanY.toFixed(1)} mm)
                      </strong>
                    </div>
                    {sheet.yAutoFix.fixed ? (
                      <div className="y-autofix-row mono">
                        <span>Sau tự kéo ({sheet.yAutoFix.shiftY.toFixed(1)} mm):</span>
                        <strong>
                          Y {sheet.yAutoFix.afterMinY.toFixed(1)} → {sheet.yAutoFix.afterMaxY.toFixed(1)}{' '}
                          mm
                        </strong>
                      </div>
                    ) : (
                      <p className="y-autofix-note">
                        Tổng bề rộng phôi vượt {sheet.yAutoFix.standardMaxY} mm nên không thể tự kéo.
                        Đang chặn Lưu đè thư mục — vui lòng mở Chỉnh sửa 2D kéo cho lọt khổ hoặc xóa
                        tấm này.
                      </p>
                    )}
                    {yOverflowStatus && !yOverflowStatus.showFixedBadge && sheet.yAutoFix.fixed && (
                      <p className="y-autofix-note">
                        Sau chỉnh sửa 2D hiện tại: Y {yOverflowStatus.currentMinY.toFixed(1)} →{' '}
                        {yOverflowStatus.currentMaxY.toFixed(1)} mm (vượt vùng cho phép từ{' '}
                        {yOverflowStatus.minBottomMargin.toFixed(1)} đến{' '}
                        {yOverflowStatus.maxAllowedY.toFixed(1)} mm). Đang chặn Lưu đè thư mục.
                      </p>
                    )}
                    {yOverflowStatus?.showFixedBadge && !sheet.yAutoFix.fixed && (
                      <div className="y-autofix-row mono">
                        <span>Sau chỉnh sửa 2D:</span>
                        <strong>
                          Y {yOverflowStatus.currentMinY.toFixed(1)} →{' '}
                          {yOverflowStatus.currentMaxY.toFixed(1)} mm (đã lọt khổ, cho phép lưu đè)
                        </strong>
                      </div>
                    )}
                  </div>
                )}

                <div className="summary-row">
                  <span>Phạm vi phôi trục Y</span>
                  <strong className="mono">
                    {validation.partsBounds.minY.toFixed(1)} → {validation.partsBounds.maxY.toFixed(1)}{' '}
                    mm
                  </strong>
                </div>

                <div className="summary-row">
                  <span>Dài toàn tấm X</span>
                  <strong className={`mono ${validation.exceedsMaxX ? 'text-warn' : ''}`}>
                    {validation.bounds.maxX.toFixed(1)} mm (≤ 6100)
                  </strong>
                </div>

                <div className="summary-row">
                  <span>Chi tiết và lỗ</span>
                  <strong className="mono">
                    {validation.parts.length} phôi
                    {nestedCount > 0 ? ` (${nestedCount} lồng)` : ''} · {validation.holes.length} lỗ
                    {dividerCount > 0 ? ` · ${dividerCount} chia` : ''}
                  </strong>
                </div>

                {ripCutInfo ? (
                  <div className="summary-row">
                    <span>Cắt đứt cuối tấm</span>
                    <strong className="text-accent mono">
                      X{ripCutInfo.x.toFixed(1)} (Y{ripCutInfo.adjustedStartY.toFixed(1)} → Y
                      {ripCutInfo.adjustedEndY.toFixed(1)})
                    </strong>
                  </div>
                ) : (
                  <div className="summary-row">
                    <span>Cắt đứt cuối tấm</span>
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
          </section>

          <section className="param-card">
            <div className="param-card-head">
              <p className="section-title-cap">Thông số kích thước xưởng</p>
              <button
                type="button"
                className="btn-secondary btn-xs"
                onClick={onOpenWorkshopSettings}
              >
                <IconSettings className="ui-icon-xs" />
                <span>Cài đặt xưởng</span>
              </button>
            </div>
            <div className="workshop-digest-grid mono">
              <span>
                Khổ chuẩn Y: <strong>{params.maxY} mm</strong>
              </span>
              <span>
                Khổ thực: <strong>{params.actualSheetWidthMm} mm</strong>
              </span>
              <span>
                Lùi mép Y: <strong>{params.edgeSeekOffsetY} mm</strong>
              </span>
              <span>
                Lùi mép X: <strong>{params.edgeSeekOffsetX} mm</strong>
              </span>
              <span>
                Tôn thừa: <strong>≥ {params.remnantMinShortMm} × {params.remnantMinLongMm}</strong>
              </span>
              <span>
                Chẻ xương: <strong>≤ {params.skeletonBridgeMaxDistanceMm} mm</strong>
              </span>
              <span>
                Gap phôi nhỏ: <strong>{params.microJointMm} mm</strong>
              </span>
              <span>
                Tự tắt an toàn: <strong>≥ {params.autoPilotUnsafeMinGainPct}%</strong>
              </span>
              <span>
                Bước đẩy 2D: <strong>{params.edit2DNudgeStepMm} mm</strong>
              </span>
            </div>
          </section>
        </div>
      )}
    </aside>
  );
});
