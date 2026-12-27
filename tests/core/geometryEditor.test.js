import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CAMDUCT_ERROR_CODES,
  CNC_GUARDRAILS,
  DEFAULT_MIN_PART_GAP_MM,
  EDIT_COLLISION_CODES,
  OPTIMIZE_MODES,
  REMNANT_MODES,
  adjustRipCut,
  applyAutoShiftRipCutIfNeeded,
  buildCollisionContext,
  checkDragCollisions,
  checkEditCollisions,
  checkRotateCollisions,
  collectSubtreeContourIds,
  computeContourBounds,
  computeSelectionPivot,
  createEditHistory,
  deleteProgramContours,
  findPartsInSelectionBox,
  findStrayOrErrorContourAtPoint,
  generateSeYoungCnc,
  getDeletableCamductStrayIds,
  hasProgramGeometryChanged,
  optimizeCuttingPath,
  parseSeYoungCnc,
  pushEditSnapshot,
  redoEditHistory,
  resetEditHistory,
  resolveActiveBridgePartIds,
  resolveConstrainedRotation,
  resolveConstrainedTranslation,
  rotateProgramContours,
  translateProgramContours,
  undoEditHistory,
  updateRipCutX,
  validateSheet,
} from '../../src/core/index.js';
import { resolveSheetExportState } from '../../src/App.jsx';

const FIXTURE_DIR = path.resolve(process.cwd(), 'tests/fixtures/cnc');

function loadFixture(filename) {
  const raw = fs.readFileSync(path.join(FIXTURE_DIR, filename), 'utf8');
  const parsed = parseSeYoungCnc(raw);
  const validation = validateSheet(parsed, {
    maxY: CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
    maxX: CNC_GUARDRAILS.DEFAULT_MAX_X_MM,
    excludeRipCutFromYCheck: true,
  });
  return { raw, parsed, validation };
}

function getArcSignatureList(program, contourIds = null) {
  const idSet = contourIds ? new Set(contourIds) : null;
  const list = [];
  for (const c of program.contours) {
    if (idSet && !idSet.has(c.id)) continue;
    for (let i = 0; i < c.segments.length; i += 1) {
      const s = c.segments[i];
      if (s.type === 'G02' || s.type === 'G03') {
        const chord = Math.hypot(s.to.x - s.from.x, s.to.y - s.from.y);
        list.push({
          contourId: c.id,
          segIndex: i,
          type: s.type,
          radius: s.radius,
          chord,
        });
      }
    }
  }
  return list;
}

describe('geometryEditor — Lõi Chỉnh sửa 2D thuần JS (Đợt 4A)', () => {
  it('1. 290.CNC: tịnh tiến & xoay cứng 90°/180°/37° kéo trọn cây con phôi lồng Cấp 2 (không double-transform)', () => {
    const { parsed, validation } = loadFixture('290.CNC');
    // Phôi #7 chứa lỗ Cấp 1 (#6) và phôi lồng Cấp 2 (#5)
    const subtree = collectSubtreeContourIds(validation, [7]);
    expect(subtree.has(7)).toBe(true);
    expect(subtree.has(6)).toBe(true);
    expect(subtree.has(5)).toBe(true);

    // Chọn đồng thời cả cha (#7) lẫn con (#5) -> chỉ biến đổi 1 lần duy nhất
    const movedBoth = translateProgramContours(parsed, validation, [7, 5], 120.5, -45.3);
    expect(movedBoth.movedContourIds.sort((a, b) => a - b)).toEqual([5, 6, 7]);
    const c5Orig = parsed.contours.find((c) => c.id === 5);
    const c5Moved = movedBoth.program.contours.find((c) => c.id === 5);
    expect(c5Moved.startPoint.x).toBeCloseTo(c5Orig.startPoint.x + 120.5, 5);
    expect(c5Moved.startPoint.y).toBeCloseTo(c5Orig.startPoint.y - 45.3, 5);

    // Xoay 90° và 180° với tâm xoay làm tròn 0.1 mm -> sai số kích thước 0.000 mm
    const pivot = computeSelectionPivot(parsed, subtree);
    expect(pivot.x).toBe(Math.round(pivot.x * 10) / 10);
    expect(pivot.y).toBe(Math.round(pivot.y * 10) / 10);

    const rot90 = rotateProgramContours(parsed, validation, [7], 90);
    const b7Orig = computeContourBounds(parsed.contours.find((c) => c.id === 7));
    const b7Rot90 = computeContourBounds(rot90.program.contours.find((c) => c.id === 7));
    expect(Math.abs(b7Rot90.width - b7Orig.height)).toBeLessThan(1e-6);
    expect(Math.abs(b7Rot90.height - b7Orig.width)).toBeLessThan(1e-6);

    const rot180 = rotateProgramContours(parsed, validation, [7], 180);
    const val180 = validateSheet(rot180.program, { maxY: 1200, excludeRipCutFromYCheck: true });
    expect(val180.hasCamductErrors).toBe(false);
    expect(val180.nestedParts.some((p) => p.id === 5)).toBe(true);

    // Xoay tự do 37° (chỉ cụm #7+#6+#5 tách ra khoảng trống riêng để kiểm tra cây lồng phôi)
    const isolatedProgram = {
      ...parsed,
      contours: parsed.contours.filter((c) => subtree.has(c.id)),
    };
    const isolatedVal = validateSheet(isolatedProgram, { maxY: 2000, excludeRipCutFromYCheck: true });
    const rot37 = rotateProgramContours(isolatedProgram, isolatedVal, [7], 37);
    const val37 = validateSheet(rot37.program, { maxY: 2000, excludeRipCutFromYCheck: true });
    expect(val37.hasCamductErrors).toBe(false);
    expect(val37.nestedParts.some((p) => p.id === 5)).toBe(true);

    // Chọn riêng phôi Cấp 2 (#5) dịch nhẹ bên trong lỗ -> không làm dịch chuyển cha #7 và lỗ #6
    const movedChildOnly = translateProgramContours(parsed, validation, [5], 5.0, 0);
    expect(movedChildOnly.movedContourIds).toEqual([5]);
    const c7Orig = parsed.contours.find((c) => c.id === 7);
    const c7After = movedChildOnly.program.contours.find((c) => c.id === 7);
    expect(c7After.startPoint).toEqual(c7Orig.startPoint);
  });

  it('2. 292.CNC: tịnh tiến & xoay 90°/180°/45° bảo toàn trọn vẹn đường chia nội bộ dấu ngã (0 lỗi CAMduct)', () => {
    const { parsed, validation } = loadFixture('292.CNC');
    // Phôi #22 chứa 3 đường chia dấu ngã #19, #20, #21
    const sub22 = collectSubtreeContourIds(validation, [22]);
    expect(Array.from(sub22).sort((a, b) => a - b)).toEqual([19, 20, 21, 22]);

    // Tách riêng cụm #22 + 3 đường chia để xoay mọi góc 90°, 180°, 45° mà không chạm phôi lân cận
    const clusterProg = {
      ...parsed,
      contours: parsed.contours.filter((c) => sub22.has(c.id)),
    };
    const clusterVal = validateSheet(clusterProg, { maxY: 2000, excludeRipCutFromYCheck: true });

    const moved = translateProgramContours(clusterProg, clusterVal, [22], 250.4, 110.2);
    const valMoved = validateSheet(moved.program, { maxY: 2000, excludeRipCutFromYCheck: true });
    expect(valMoved.hasCamductErrors).toBe(false);
    expect(valMoved.dividers.map((d) => d.id).sort((a, b) => a - b)).toEqual([19, 20, 21]);

    for (const angle of [90, 180, 45]) {
      const rot = rotateProgramContours(clusterProg, clusterVal, [22], angle);
      const valRot = validateSheet(rot.program, { maxY: 2000, excludeRipCutFromYCheck: true });
      expect(valRot.hasCamductErrors).toBe(false);
      expect(valRot.dividers.map((d) => d.id).sort((a, b) => a - b)).toEqual([19, 20, 21]);
    }
  });

  it('3. 304.CNC: bảo toàn tuyệt đối chiều cung G02/G03 và bán kính R khi tịnh tiến & xoay 90°/180°/33.5°', () => {
    const { parsed, validation } = loadFixture('304.CNC');
    const origArcs = getArcSignatureList(parsed);
    expect(origArcs.length).toBe(18);

    const allPartIds = validation.parts.map((p) => p.id);

    // Tịnh tiến toàn bộ phôi: giữ nguyên 100% G02/G03 và bán kính R
    const moved = translateProgramContours(parsed, validation, allPartIds, 120.0, -30.0);
    const movedArcs = getArcSignatureList(moved.program);
    expect(movedArcs.length).toBe(origArcs.length);
    for (let i = 0; i < origArcs.length; i += 1) {
      expect(movedArcs[i].type).toBe(origArcs[i].type);
      expect(movedArcs[i].radius).toBe(origArcs[i].radius);
    }

    // Xoay 90° và 180°: giữ nguyên 100.000% G02/G03 và R (do pivot làm tròn 0.1 mm)
    for (const angle of [90, 180]) {
      const rot = rotateProgramContours(parsed, validation, allPartIds, angle);
      const rotArcs = getArcSignatureList(rot.program);
      expect(rotArcs.length).toBe(origArcs.length);
      for (let i = 0; i < origArcs.length; i += 1) {
        expect(rotArcs[i].type).toBe(origArcs[i].type);
        expect(rotArcs[i].radius).toBe(origArcs[i].radius);
        expect(rotArcs[i].chord).toBeLessThanOrEqual(2 * Math.abs(rotArcs[i].radius) + 1e-6);
      }
    }

    // Xoay góc tự do 33.5°: giữ chiều G02/G03, dây cung luôn <= 2*|R| sau làm tròn SeYoung 1 thập phân
    const rotFree = rotateProgramContours(parsed, validation, allPartIds, 33.5);
    const freeArcs = getArcSignatureList(rotFree.program);
    expect(freeArcs.length).toBe(origArcs.length);
    for (let i = 0; i < origArcs.length; i += 1) {
      expect(freeArcs[i].type).toBe(origArcs[i].type);
      expect(Math.abs(freeArcs[i].radius - origArcs[i].radius)).toBeLessThanOrEqual(0.11);
      expect(freeArcs[i].chord).toBeLessThanOrEqual(2 * Math.abs(freeArcs[i].radius) + 1e-6);
    }

    // Xuất SeYoung 1 chữ số thập phân sạch, không -0.0, parse ngược lại không rơi cung tròn
    const cncOut = generateSeYoungCnc(rotFree.program);
    expect(cncOut).not.toContain('-0.0');
    expect(cncOut.endsWith('M03\r\n')).toBe(true);
    const reparsed = parseSeYoungCnc(cncOut);
    expect(reparsed.stats.arcCount).toBe(18);
  });

  it('4. Kiểm tra va chạm & vượt khổ 60 FPS (đè phôi, X<0, Y<0, Y>maxY, chạm đường cắt đứt, lồng phôi Cấp 2)', () => {
    const { parsed, validation } = loadFixture('290.CNC');
    const p1 = validation.parts.find((p) => p.id === 1) ?? validation.parts[0];
    const p2 = validation.parts.find((p) => p.id !== p1.id && p.nestingLevel === 0);

    // 4a. Kéo p1 đè lên p2 -> báo PART_COLLISION
    const dxToP2 = (p2.bounds.minX + p2.bounds.maxX) / 2 - (p1.bounds.minX + p1.bounds.maxX) / 2;
    const dyToP2 = (p2.bounds.minY + p2.bounds.maxY) / 2 - (p1.bounds.minY + p1.bounds.maxY) / 2;
    const ctx1 = buildCollisionContext(validation, collectSubtreeContourIds(validation, [p1.id]), {
      maxY: 1200,
    });
    const dragCollide = checkDragCollisions(ctx1, dxToP2, dyToP2);
    expect(dragCollide.hasViolation).toBe(true);
    expect(dragCollide.issues.some((i) => i.code === EDIT_COLLISION_CODES.PART_COLLISION)).toBe(true);
    expect(dragCollide.collidingPartIds).toContain(p1.id);
    expect(dragCollide.collidingPartIds).toContain(p2.id);

    // 4b. Kéo vượt X < 0, Y < 0, Y > 1200 -> bắt đủ cả 3 mã vượt khổ
    const dragNegX = checkDragCollisions(ctx1, -(p1.bounds.minX + 10), 0);
    expect(dragNegX.issues.some((i) => i.code === EDIT_COLLISION_CODES.EXCEEDS_MIN_X)).toBe(true);

    const dragNegY = checkDragCollisions(ctx1, 0, -(p1.bounds.minY + 10));
    expect(dragNegY.issues.some((i) => i.code === EDIT_COLLISION_CODES.EXCEEDS_MIN_Y)).toBe(true);

    const dragOverY = checkDragCollisions(ctx1, 0, 1200 - p1.bounds.maxY + 25);
    expect(dragOverY.issues.some((i) => i.code === EDIT_COLLISION_CODES.EXCEEDS_MAX_Y)).toBe(true);

    // 4c. Kéo vượt đường cắt đứt cuối tấm -> bắt TOUCHES_RIP_CUT + gợi ý suggestedRipCutX
    const ripX = validation.ripCut.contour.startPoint.x;
    const dragOverRip = checkDragCollisions(ctx1, ripX - p1.bounds.maxX + 30, 0);
    expect(dragOverRip.issues.some((i) => i.code === EDIT_COLLISION_CODES.TOUCHES_RIP_CUT)).toBe(true);
    expect(dragOverRip.suggestedRipCutX).toBeGreaterThan(ripX);

    // 4d. Đẩy đường cắt đứt vượt chốt phụ 6100 mm -> validateSheet vẫn giữ cảnh báo EXCEEDS_MAX_X
    const shiftedOver6100 = translateProgramContours(
      parsed,
      validation,
      [p1.id],
      6150 - p1.bounds.maxX,
      0,
    );
    const ripShifted = applyAutoShiftRipCutIfNeeded(
      shiftedOver6100.program,
      validation.ripCut.id,
    );
    expect(ripShifted.shifted).toBe(true);
    expect(ripShifted.ripCutX).toBeGreaterThan(6100);
    const valOver6100 = validateSheet(ripShifted.program, {
      maxY: 1200,
      maxX: 6100,
      excludeRipCutFromYCheck: true,
    });
    expect(valOver6100.exceedsMaxX).toBe(true);
    expect(valOver6100.warnings.some((w) => w.code === 'EXCEEDS_MAX_X')).toBe(true);

    // 4e. Phôi Cấp 2 (#5) nằm lọt trong lỗ #6 của #7: dịch 1 mm trong lỗ không va chạm, dịch mạnh đè biên lỗ báo va chạm
    const ctx5 = buildCollisionContext(validation, new Set([5]), { maxY: 1200 });
    const safeInsideHole = checkDragCollisions(ctx5, 0.5, 0);
    expect(safeInsideHole.issues.some((i) => i.code === EDIT_COLLISION_CODES.PART_COLLISION)).toBe(
      false,
    );
    const hitHoleWall = checkDragCollisions(ctx5, 300, 0);
    expect(hitHoleWall.issues.some((i) => i.code === EDIT_COLLISION_CODES.PART_COLLISION)).toBe(true);

    // 4f. Quét khung chọn nhiều phôi & checkEditCollisions tĩnh
    const boxIds = findPartsInSelectionBox(validation, { x1: 0, y1: 0, x2: 6000, y2: 1200 });
    expect(boxIds.length).toBe(validation.parts.length);
    const cleanStatic = checkEditCollisions(parsed, { validation, maxY: 1200 });
    expect(cleanStatic.hasViolation).toBe(false);
  });

  it('5. Xóa trực tiếp nét cắt lạ CAMduct (giữ ổn định ID phôi) và xóa phôi chọn kèm cây con', () => {
    const { parsed, validation } = loadFixture('290.CNC');
    const hostPart = validation.parts.find((p) => p.nestingLevel === 0);
    const cx = (hostPart.bounds.minX + hostPart.bounds.maxX) / 2;
    const cy = (hostPart.bounds.minY + hostPart.bounds.maxY) / 2;

    // Chèn 1 nét cắt lạ nằm trong lòng phôi hostPart
    const strayId = 999;
    const withStray = {
      ...parsed,
      contours: [
        ...parsed.contours,
        {
          id: strayId,
          startPoint: { x: cx - 10, y: cy, z: 0 },
          endPoint: { x: cx + 10, y: cy, z: 0 },
          segments: [
            {
              type: 'G01',
              from: { x: cx - 10, y: cy, z: 0 },
              to: { x: cx + 10, y: cy, z: 0 },
            },
          ],
          isClosed: false,
        },
      ],
    };

    const valWithStray = validateSheet(withStray, { maxY: 1200, excludeRipCutFromYCheck: true });
    expect(
      valWithStray.camductErrors.some((e) => e.code === CAMDUCT_ERROR_CODES.STRAY_CUT_INSIDE_PART),
    ).toBe(true);
    expect(getDeletableCamductStrayIds(valWithStray)).toEqual([strayId]);

    // Hit-test bắt trúng đúng nét cắt lạ khi bấm gần nó
    const hitStray = findStrayOrErrorContourAtPoint(valWithStray, cx, cy + 2, 5);
    expect(hitStray?.id).toBe(strayId);

    // Xóa nét lạ -> 0 lỗi CAMduct, giữ nguyên toàn bộ ID phôi gốc
    const origPartIds = validation.parts.map((p) => p.id);
    const delStray = deleteProgramContours(withStray, valWithStray, [strayId]);
    expect(delStray.deletedContourIds).toEqual([strayId]);
    const valClean = validateSheet(delStray.program, { maxY: 1200, excludeRipCutFromYCheck: true });
    expect(valClean.hasCamductErrors).toBe(false);
    expect(valClean.parts.map((p) => p.id)).toEqual(origPartIds);

    // Xóa phôi Cấp 0 (#22 trên 292.CNC) -> xóa luôn 3 đường chia dấu ngã, tuyệt đối không xóa rip_cut
    const f292 = loadFixture('292.CNC');
    const ripId292 = f292.validation.ripCut.id;
    const delPart = deleteProgramContours(f292.parsed, f292.validation, [22, ripId292]);
    expect(delPart.deletedContourIds.sort((a, b) => a - b)).toEqual([19, 20, 21, 22]);
    expect(delPart.program.contours.some((c) => c.id === ripId292)).toBe(true);
  });

  it('6. Lịch sử Hoàn tác / Làm lại / Khôi phục bố trí gốc khớp từng byte SeYoung', () => {
    const { parsed, validation } = loadFixture('290.CNC');
    const origCnc = generateSeYoungCnc(parsed);

    let hist = createEditHistory(parsed);
    expect(hasProgramGeometryChanged(parsed, hist.present)).toBe(false);

    const step1 = translateProgramContours(hist.present, validation, [7], 20, 0).program;
    hist = pushEditSnapshot(hist, step1, 'Di chuyển');
    const val1 = validateSheet(hist.present, { maxY: 1200, excludeRipCutFromYCheck: true });

    const step2 = rotateProgramContours(hist.present, val1, [7], 180).program;
    hist = pushEditSnapshot(hist, step2, 'Xoay 180°');
    const step2Cnc = generateSeYoungCnc(hist.present);
    const val2 = validateSheet(hist.present, { maxY: 1200, excludeRipCutFromYCheck: true });

    const step3 = deleteProgramContours(hist.present, val2, [7]).program;
    hist = pushEditSnapshot(hist, step3, 'Xóa phôi');
    expect(hasProgramGeometryChanged(parsed, hist.present)).toBe(true);

    // Undo 3 lần quay về đúng bản gốc từng byte
    hist = undoEditHistory(hist);
    expect(generateSeYoungCnc(hist.present)).toBe(step2Cnc);
    hist = undoEditHistory(hist);
    hist = undoEditHistory(hist);
    expect(generateSeYoungCnc(hist.present)).toBe(origCnc);
    expect(hasProgramGeometryChanged(parsed, hist.present)).toBe(false);

    // Redo 2 lần quay lại bước 2
    hist = redoEditHistory(hist);
    hist = redoEditHistory(hist);
    expect(generateSeYoungCnc(hist.present)).toBe(step2Cnc);

    // Reset về gốc (có thể undo ngược lại nếu bấm nhầm)
    hist = resetEditHistory(hist, parsed);
    expect(generateSeYoungCnc(hist.present)).toBe(origCnc);
    hist = undoEditHistory(hist);
    expect(generateSeYoungCnc(hist.present)).toBe(step2Cnc);
  });

  it('7. Override Cắt nối cầu theo từng phôi (bridgeCutOverrides) & bảo toàn khóa Gap giữ phôi', () => {
    const { parsed, validation } = loadFixture('292.CNC');
    const partIds = validation.parts.map((p) => p.id);
    const [a, b] = partIds;

    // Tắt nối cầu chung + bật riêng cho 2 phôi [a, b]
    const activeOnlyAB = resolveActiveBridgePartIds(validation, {
      bridgeCutEnabled: false,
      bridgeCutOverrides: { [a]: true, [b]: true },
    });
    expect(Array.from(activeOnlyAB).sort((x, y) => x - y)).toEqual([a, b].sort((x, y) => x - y));

    // Bật nối cầu chung + cấm riêng phôi a -> mọi cầu nối phát sinh không được chạm phôi a
    const optDisableA = optimizeCuttingPath(parsed, {
      bridgeCutEnabled: true,
      bridgeCutOverrides: { [a]: false },
      microJointEnabled: false,
      remnantMode: REMNANT_MODES.OFF,
    });
    expect(
      optDisableA.bridges.every((br) => br.fromPartId !== a && br.toPartId !== a),
    ).toBe(true);

    // Khóa Rào chắn #5: phôi có Gap giữ phôi tuyệt đối không bị nối cầu dù bật override nối cầu
    const optGapLock = optimizeCuttingPath(parsed, {
      bridgeCutEnabled: false,
      bridgeCutOverrides: { [a]: true, [b]: true },
      microJointEnabled: false,
      microJointOverrides: { [a]: true },
      remnantMode: REMNANT_MODES.OFF,
    });
    expect(
      optGapLock.bridges.every((br) => br.fromPartId !== a && br.toPartId !== a),
    ).toBe(true);
  });

  it('8. Đồng bộ toàn chuỗi xuất SeYoung 1 thập phân, originalParsed hasChanges & khóa tệp *_Rebuild.CNC', () => {
    const { parsed, validation } = loadFixture('304.CNC');
    const pFirst = validation.parts[0];
    const edited = translateProgramContours(parsed, validation, [pFirst.id], 15.0, 0).program;
    const ripUpdated = updateRipCutX(edited, validation.ripCut.contour.startPoint.x + 20, {
      ripCutId: validation.ripCut.id,
    }).program;

    // Chạy trọn pipeline: validateSheet -> adjustRipCut -> optimizeCuttingPath (smart) -> generateSeYoungCnc
    const adj = adjustRipCut(ripUpdated);
    const opt = optimizeCuttingPath(adj.program, {
      remnantMode: REMNANT_MODES.SMART,
      safeCutEnabled: true,
      bridgeCutEnabled: true,
    });
    const outCnc = generateSeYoungCnc(opt.program);
    expect(outCnc).not.toContain('-0.0');
    expect(outCnc.endsWith('M03\r\n')).toBe(true);
    // Mọi tọa độ X/Y/Z/R trong file xuất đều đúng chuẩn 1 chữ số thập phân
    const coordTokens = outCnc.match(/[XYZR][+-]?\d+(?:\.\d+)?/g) || [];
    expect(coordTokens.length).toBeGreaterThan(20);
    for (const tok of coordTokens) {
      expect(tok).toMatch(/^[XYZR]-?\d+\.\d$/);
    }

    // Kiểm tra resolveSheetExportState: đã chỉnh sửa 2D nhưng chọn Tệp gốc + Tắt tôn thừa -> hasChanges vẫn phải là true!
    const params = {
      maxY: 1200,
      actualSheetWidthMm: 1205,
      edgeSeekOffsetY: 2,
      edgeSeekOffsetX: 2,
      overcutMm: 1,
      clampYToZero: true,
      clampXToZero: true,
      remnantMode: REMNANT_MODES.OFF,
      remnantClearanceMm: 4,
      remnantMinShortMm: 100,
      remnantMinLongMm: 500,
      remnantMaxSegmentLengthMm: 3000,
      microJointMm: 0.8,
      smallPartMaxXMm: 50,
      smallPartBothLtMm: 200,
      bridgeMaxDistanceMm: 25,
      skeletonBridgeMaxDistanceMm: 300,
      splitHalfMinSavingPerPierceMm: 150,
      autoPilotUnsafeMinGainPct: 3,
    };

    const editedSheetItem = {
      id: 'sheet-edit-1',
      name: '304.CNC',
      originalParsed: parsed,
      parsed: ripUpdated,
      validation: validateSheet(ripUpdated, { maxY: 1200, excludeRipCutFromYCheck: true }),
      isRebuiltFile: false,
    };
    const exportCtx = {
      params,
      hasManualRipCutEdit: false,
      sheetConfigsById: {
        'sheet-edit-1': {
          selectedMode: OPTIMIZE_MODES.ORIGINAL,
          remnantMode: REMNANT_MODES.OFF,
          safeCutEnabled: true,
          holeCutMode: 'before',
          bridgeCutEnabled: false,
          microJointEnabled: false,
          autoPilotStatus: 'manual',
        },
      },
      microJointOverridesBySheet: {},
      bridgeCutOverridesBySheet: {},
      customStartPointsBySheet: {},
      customRemnantRectsBySheet: {},
    };
    const exportRes = resolveSheetExportState(editedSheetItem, exportCtx);
    expect(exportRes.hasChanges).toBe(true);

    // Tệp chỉ xem (*_Rebuild.CNC) luôn khóa hasChanges = false
    const rebuiltSheetItem = {
      ...editedSheetItem,
      id: 'sheet-rebuilt-1',
      name: '304_Rebuild.CNC',
      isRebuiltFile: true,
    };
    const rebuiltRes = resolveSheetExportState(rebuiltSheetItem, exportCtx);
    expect(rebuiltRes.hasChanges).toBe(false);
  });

  function makeRectContour(id, x1, y1, x2, y2) {
    return {
      id,
      startPoint: { x: x1, y: y1, z: 0 },
      endPoint: { x: x1, y: y1, z: 0 },
      segments: [
        { type: 'G01', from: { x: x1, y: y1, z: 0 }, to: { x: x2, y: y1, z: 0 } },
        { type: 'G01', from: { x: x2, y: y1, z: 0 }, to: { x: x2, y: y2, z: 0 } },
        { type: 'G01', from: { x: x2, y: y2, z: 0 }, to: { x: x1, y: y2, z: 0 } },
        { type: 'G01', from: { x: x1, y: y2, z: 0 }, to: { x: x1, y: y1, z: 0 } },
      ],
      isClosed: true,
    };
  }

  function makeRipCutContour(id, x, y1 = 0, y2 = 1200) {
    return {
      id,
      startPoint: { x, y: y1, z: 0 },
      endPoint: { x, y: y2, z: 0 },
      segments: [{ type: 'G01', from: { x, y: y1, z: 0 }, to: { x, y: y2, z: 0 } }],
      isClosed: false,
    };
  }

  it('9. Va chạm cứng khe 2.0 mm: kéo vào phôi lân cận & vách lỗ Cấp 1 dừng khựng sát 2.0 mm không đè, không báo đỏ oan khe 2–3 mm', () => {
    expect(DEFAULT_MIN_PART_GAP_MM).toBe(2.0);
    expect(CNC_GUARDRAILS.EDIT_2D_DEFAULTS.MIN_PART_GAP_MM).toBe(2.0);

    // 9a. Hai phôi chữ nhật tách nhau 100 mm theo trục X -> kéo phôi #1 về phải 200 mm phải khựng cách #2 đúng 2.0 mm
    const prog = {
      header: ['G91', 'G21'],
      contours: [
        makeRectContour(1, 50, 200, 150, 400),
        makeRectContour(2, 250, 200, 400, 400),
        makeRipCutContour(3, 1000),
      ],
      footer: ['M03'],
    };
    const val = validateSheet(prog, { maxY: 1200, maxX: 6100, excludeRipCutFromYCheck: true });
    const ctx = buildCollisionContext(val, new Set([1]), {
      maxY: 1200,
      maxX: 6100,
      minGapMm: DEFAULT_MIN_PART_GAP_MM,
      autoShiftRipCut: false,
    });

    const res = resolveConstrainedTranslation(ctx, { x: 0, y: 0 }, { x: 200, y: 0 });
    expect(res.isBlocked).toBe(true);
    expect(res.ghostDelta).toEqual({ x: 200, y: 0 });
    expect(res.violation?.hasViolation).toBe(true);
    // Khoảng trống ban đầu = 250 - 150 = 100 mm -> tối đa được đi 98.0 mm (khe 2.0 mm)
    expect(res.appliedDelta.x).toBeGreaterThanOrEqual(97.8);
    expect(res.appliedDelta.x).toBeLessThanOrEqual(98.1);
    expect(res.appliedDelta.y).toBe(0);
    expect(checkDragCollisions(ctx, res.appliedDelta.x, res.appliedDelta.y).hasViolation).toBe(false);

    // 9b. Phôi lồng Cấp 2 (#5) nằm trong lỗ Cấp 1 (#6) trên 290.CNC: kéo mạnh sang phải khựng sát vách lỗ >= 2.0 mm
    const f290 = loadFixture('290.CNC');
    const p5 = f290.validation.parts.find((p) => p.id === 5);
    const h6 = f290.validation.holes.find((h) => h.id === 6);
    const ctx5 = buildCollisionContext(f290.validation, new Set([5]), {
      maxY: 1200,
      minGapMm: DEFAULT_MIN_PART_GAP_MM,
    });
    const res5 = resolveConstrainedTranslation(ctx5, { x: 0, y: 0 }, { x: 400, y: 0 });
    expect(res5.isBlocked).toBe(true);
    expect(res5.appliedDelta.x).toBeGreaterThan(200);
    expect(checkDragCollisions(ctx5, res5.appliedDelta.x, res5.appliedDelta.y).hasViolation).toBe(
      false,
    );
    const remainingGapToHoleRight = h6.bounds.maxX - (p5.bounds.maxX + res5.appliedDelta.x);
    expect(remainingGapToHoleRight).toBeGreaterThanOrEqual(1.9);
    expect(remainingGapToHoleRight).toBeLessThanOrEqual(2.2);

    // 9c. Tấm CAMduct thật xếp khe 2.4 mm (197.CNC) không bị báo đỏ oan ở ngưỡng mặc định 2.0 mm
    const f197 = loadFixture('197.CNC');
    const static197 = checkEditCollisions(f197.parsed, {
      validation: f197.validation,
      maxY: 1200,
      maxX: 6100,
    });
    expect(static197.collidingPartIds).toEqual([]);
  });

  it('10. Trượt dọc cạnh phôi & mép tôn (Y=0 / Y=maxY / X=0) và tôn trọng autoShiftRipCut', () => {
    const prog = {
      header: ['G91', 'G21'],
      contours: [
        makeRectContour(1, 100, 100, 200, 250),
        makeRectContour(2, 100, 350, 450, 500),
        makeRipCutContour(3, 600),
      ],
      footer: ['M03'],
    };
    const val = validateSheet(prog, { maxY: 1200, maxX: 6100, excludeRipCutFromYCheck: true });

    // 10a. Kéo chéo đâm xuống dưới mép tôn Y < 0 -> Y khựng sát 0, X vẫn trượt mượt sang phải +220 mm
    const ctxNoShift = buildCollisionContext(val, new Set([1]), {
      maxY: 1200,
      maxX: 6100,
      minGapMm: DEFAULT_MIN_PART_GAP_MM,
      autoShiftRipCut: false,
    });
    const slideBottom = resolveConstrainedTranslation(ctxNoShift, { x: 0, y: 0 }, { x: 220, y: -180 });
    expect(slideBottom.isBlocked).toBe(true);
    expect(slideBottom.appliedDelta.x).toBeCloseTo(220, 1);
    expect(slideBottom.appliedDelta.y).toBeGreaterThanOrEqual(-100.1);
    expect(slideBottom.appliedDelta.y).toBeLessThanOrEqual(-99.8);
    expect(
      checkDragCollisions(ctxNoShift, slideBottom.appliedDelta.x, slideBottom.appliedDelta.y)
        .hasViolation,
    ).toBe(false);

    // 10b. Kéo chéo đâm lên cạnh dưới phôi #2 (Y=350) -> Y khựng ở khe 2.0 mm (dy <= 98 mm), X trượt dọc cạnh sang +180 mm
    const slidePartEdge = resolveConstrainedTranslation(
      ctxNoShift,
      { x: 0, y: 0 },
      { x: 180, y: 140 },
    );
    expect(slidePartEdge.isBlocked).toBe(true);
    expect(slidePartEdge.appliedDelta.x).toBeCloseTo(180, 1);
    expect(slidePartEdge.appliedDelta.y).toBeGreaterThanOrEqual(97.8);
    expect(slidePartEdge.appliedDelta.y).toBeLessThanOrEqual(98.1);
    expect(
      checkDragCollisions(ctxNoShift, slidePartEdge.appliedDelta.x, slidePartEdge.appliedDelta.y)
        .hasViolation,
    ).toBe(false);

    // 10c. autoShiftRipCut = false chặn trước X600 (tối đa maxX <= 598), autoShiftRipCut = true cho đi vượt X600 tới <= 6100
    const blockedRip = resolveConstrainedTranslation(ctxNoShift, { x: 0, y: 0 }, { x: 500, y: 0 });
    expect(blockedRip.isBlocked).toBe(true);
    expect(200 + blockedRip.appliedDelta.x).toBeLessThanOrEqual(598.1);

    const ctxAutoShift = buildCollisionContext(val, new Set([1]), {
      maxY: 1200,
      maxX: 6100,
      minGapMm: DEFAULT_MIN_PART_GAP_MM,
      autoShiftRipCut: true,
    });
    const passRip = resolveConstrainedTranslation(ctxAutoShift, { x: 0, y: 0 }, { x: 500, y: 0 });
    expect(passRip.isBlocked).toBe(false);
    expect(passRip.appliedDelta).toEqual({ x: 500, y: 0 });

    // Nhưng vượt quá chốt phụ maxX = 6100 mm vẫn bị chặn cứng
    const blockedMaxX = resolveConstrainedTranslation(
      ctxAutoShift,
      { x: 0, y: 0 },
      { x: 6000, y: 0 },
    );
    expect(blockedMaxX.isBlocked).toBe(true);
    expect(200 + blockedMaxX.appliedDelta.x).toBeLessThanOrEqual(6100.1);
  });

  it('11. Nhảy cóc qua phôi chắn sang vùng trống bên kia mà không bị kẹt lại', () => {
    const prog = {
      header: ['G91', 'G21'],
      contours: [
        makeRectContour(1, 50, 200, 150, 400),
        makeRectContour(2, 220, 150, 380, 450),
        makeRipCutContour(3, 1200),
      ],
      footer: ['M03'],
    };
    const val = validateSheet(prog, { maxY: 1200, maxX: 6100, excludeRipCutFromYCheck: true });
    const ctx = buildCollisionContext(val, new Set([1]), {
      maxY: 1200,
      maxX: 6100,
      minGapMm: DEFAULT_MIN_PART_GAP_MM,
      autoShiftRipCut: false,
    });

    // Kéo phôi #1 nhảy thẳng xuyên qua phôi #2 sang bãi trống bên phải (X = 550..650)
    const leap = resolveConstrainedTranslation(ctx, { x: 0, y: 0 }, { x: 500, y: 0 });
    expect(leap.isBlocked).toBe(false);
    expect(leap.appliedDelta).toEqual({ x: 500, y: 0 });
    expect(leap.ghostDelta).toBeNull();
    expect(leap.violation).toBeNull();
    expect(checkDragCollisions(ctx, leap.appliedDelta.x, leap.appliedDelta.y).hasViolation).toBe(
      false,
    );
  });

  it('12. Chặn góc xoay tự do (resolveConstrainedRotation): khựng chính xác 0.1° trước mép tôn & phôi lân cận', () => {
    // Phôi #1 dài 300 × 80 đặt nằm ngang sát mép dưới Y = 40..120 (tâm X=200, Y=80)
    // Khi xoay dương quanh tâm (200, 80), bán kính nửa đường chéo > 80 mm nên chạm mép Y=0 trước 90°
    const prog = {
      header: ['G91', 'G21'],
      contours: [
        makeRectContour(1, 50, 40, 350, 120),
        makeRectContour(2, 500, 40, 700, 240),
        makeRipCutContour(3, 1200),
      ],
      footer: ['M03'],
    };
    const val = validateSheet(prog, { maxY: 1200, maxX: 6100, excludeRipCutFromYCheck: true });
    const ctx = buildCollisionContext(val, new Set([1]), {
      maxY: 1200,
      maxX: 6100,
      minGapMm: DEFAULT_MIN_PART_GAP_MM,
      autoShiftRipCut: false,
    });

    // 12a. Xoay tự do hướng tới 90° -> bị chặn trước khi vượt Y < 0
    const rotRes = resolveConstrainedRotation(ctx, 0, 90);
    expect(rotRes.isBlocked).toBe(true);
    expect(rotRes.ghostAngleDeg).toBe(90);
    expect(rotRes.appliedAngleDeg).toBeGreaterThan(10);
    expect(rotRes.appliedAngleDeg).toBeLessThan(35);
    expect(checkRotateCollisions(ctx, rotRes.appliedAngleDeg).hasViolation).toBe(false);
    expect(checkRotateCollisions(ctx, rotRes.appliedAngleDeg + 0.3).hasViolation).toBe(true);

    // 12b. Commit đúng góc giới hạn vào chương trình -> tĩnh hoàn toàn sạch và xuất SeYoung chuẩn 1 thập phân
    const committed = rotateProgramContours(prog, val, [1], rotRes.appliedAngleDeg, {
      pivot: ctx.pivot,
    });
    const valAfter = validateSheet(committed.program, {
      maxY: 1200,
      maxX: 6100,
      excludeRipCutFromYCheck: true,
    });
    const staticCheck = checkEditCollisions(committed.program, {
      validation: valAfter,
      maxY: 1200,
      maxX: 6100,
      minGapMm: DEFAULT_MIN_PART_GAP_MM,
    });
    expect(staticCheck.hasViolation).toBe(false);
    const cncOut = generateSeYoungCnc(committed.program);
    expect(cncOut).not.toContain('-0.0');
    expect(cncOut.endsWith('M03\r\n')).toBe(true);
  });
});

