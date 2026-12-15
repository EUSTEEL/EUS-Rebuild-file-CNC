/**
 * Bộ phân tích (Parser) file .CNC chuẩn máy cắt SeYoung.
 * Lớp lõi thuần JS — không phụ thuộc DOM hay React.
 *
 * Hỗ trợ:
 * - Tọa độ tuyệt đối X, Y, Z và cung tròn G02/G03 dùng bán kính R.
 * - Mã bật/tắt mỏ cắt T01/T10 (mở) và T20/T02 (tắt).
 * - Lọc dòng chú thích lạ ((...), ;..., %, //..., #...) hoặc lệnh không hợp lệ.
 */

const CLOSED_CONTOUR_TOLERANCE_MM = 0.5;

const COMMENT_PREFIX_RE = /^(?:\(|;|%|\/\/|#)/;
const LINE_NUMBER_RE = /^N\d+\s*/i;
const COMMAND_RE = /^(G0?[0123]|T(?:01|10|20|02)|M0?3)\b(.*)$/i;

function normalizeCommand(rawCmd) {
  const upper = rawCmd.toUpperCase();
  if (upper === 'G0') return 'G00';
  if (upper === 'G1') return 'G01';
  if (upper === 'G2') return 'G02';
  if (upper === 'G3') return 'G03';
  if (upper === 'M3') return 'M03';
  return upper;
}

function parseParam(text, letter) {
  const re = new RegExp(`\\b${letter}\\s*([+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+))`, 'i');
  const match = text.match(re);
  if (!match) return null;
  const num = Number.parseFloat(match[1]);
  return Number.isFinite(num) ? num : null;
}

function stripInlineComment(line) {
  let cleaned = line.replace(/\([^)]*\)/g, '');
  const semiIdx = cleaned.indexOf(';');
  if (semiIdx !== -1) {
    cleaned = cleaned.slice(0, semiIdx);
  }
  return cleaned.trim();
}

function finalizeContour(contour) {
  const lastSeg = contour.segments[contour.segments.length - 1];
  const endPoint = lastSeg ? { ...lastSeg.to } : { ...contour.startPoint };
  const closeDist = Math.hypot(
    endPoint.x - contour.startPoint.x,
    endPoint.y - contour.startPoint.y,
  );
  return {
    id: contour.id,
    startPoint: contour.startPoint,
    endPoint,
    segments: contour.segments,
    isClosed: contour.segments.length > 1 && closeDist <= CLOSED_CONTOUR_TOLERANCE_MM,
  };
}

/**
 * Phân tích chuỗi nội dung file .CNC SeYoung thành cấu trúc chương trình chuẩn.
 * @param {string} rawText Nội dung file .CNC gốc.
 * @returns {{
 *   contours: Array<{
 *     id: number,
 *     startPoint: { x: number, y: number, z: number },
 *     endPoint: { x: number, y: number, z: number },
 *     segments: Array<{ type: 'G01'|'G02'|'G03', from: { x: number, y: number, z: number }, to: { x: number, y: number, z: number }, radius?: number }>,
 *     isClosed: boolean
 *   }>,
 *   ignoredLines: Array<{ lineNumber: number, text: string }>,
 *   hasEndMarker: boolean,
 *   stats: { totalLines: number, parsedContours: number, ignoredCount: number, arcCount: number }
 * }}
 */
export function parseSeYoungCnc(rawText) {
  if (typeof rawText !== 'string') {
    throw new TypeError('Nội dung file CNC phải là chuỗi ký tự.');
  }

  const rawLines = rawText.split(/\r?\n/);
  const contours = [];
  const ignoredLines = [];
  const duplicateG00Lines = [];

  let currentPos = { x: 0, y: 0, z: 0 };
  let currentContour = null;
  let hasEndMarker = false;
  let arcCount = 0;
  let lastValidCmd = null;

  const closeCurrentContour = () => {
    if (!currentContour) return;
    if (currentContour.segments.length > 0) {
      contours.push(finalizeContour(currentContour));
    }
    currentContour = null;
  };

  for (let i = 0; i < rawLines.length; i += 1) {
    const lineNumber = i + 1;
    const rawTrimmed = rawLines[i].trim();
    if (!rawTrimmed) continue;

    if (COMMENT_PREFIX_RE.test(rawTrimmed)) {
      ignoredLines.push({ lineNumber, text: rawTrimmed });
      continue;
    }

    const withoutComment = stripInlineComment(rawTrimmed);
    if (!withoutComment) {
      ignoredLines.push({ lineNumber, text: rawTrimmed });
      continue;
    }

    const body = withoutComment.replace(LINE_NUMBER_RE, '').trim();
    const cmdMatch = body.match(COMMAND_RE);
    if (!cmdMatch) {
      ignoredLines.push({ lineNumber, text: rawTrimmed });
      continue;
    }

    const cmd = normalizeCommand(cmdMatch[1]);
    const args = cmdMatch[2] || '';

    if (cmd === 'G00') {
      const x = parseParam(args, 'X');
      const y = parseParam(args, 'Y');
      const z = parseParam(args, 'Z');
      const nextPos = {
        x: x ?? currentPos.x,
        y: y ?? currentPos.y,
        z: z ?? currentPos.z,
      };
      if (
        lastValidCmd === 'G00' &&
        Math.abs(nextPos.x - currentPos.x) <= 1e-6 &&
        Math.abs(nextPos.y - currentPos.y) <= 1e-6 &&
        Math.abs(nextPos.z - currentPos.z) <= 1e-6
      ) {
        duplicateG00Lines.push({
          lineNumber,
          text: rawTrimmed,
          position: { ...nextPos },
        });
        continue;
      }
      closeCurrentContour();
      currentPos = nextPos;
      lastValidCmd = 'G00';
      continue;
    }

    if (cmd === 'T01' || cmd === 'T10') {
      if (!currentContour) {
        currentContour = {
          id: contours.length + 1,
          startPoint: { ...currentPos },
          segments: [],
        };
      }
      lastValidCmd = cmd;
      continue;
    }

    if (cmd === 'T20' || cmd === 'T02') {
      closeCurrentContour();
      lastValidCmd = cmd;
      continue;
    }

    if (cmd === 'M03') {
      closeCurrentContour();
      hasEndMarker = true;
      lastValidCmd = 'M03';
      continue;
    }

    if (cmd === 'G01') {
      const x = parseParam(args, 'X');
      const y = parseParam(args, 'Y');
      const z = parseParam(args, 'Z');
      if (x === null && y === null && z === null) {
        ignoredLines.push({ lineNumber, text: rawTrimmed });
        continue;
      }
      if (!currentContour) {
        currentContour = {
          id: contours.length + 1,
          startPoint: { ...currentPos },
          segments: [],
        };
      }
      const nextPos = {
        x: x ?? currentPos.x,
        y: y ?? currentPos.y,
        z: z ?? currentPos.z,
      };
      currentContour.segments.push({
        type: 'G01',
        from: { ...currentPos },
        to: nextPos,
      });
      currentPos = nextPos;
      lastValidCmd = 'G01';
      continue;
    }

    if (cmd === 'G02' || cmd === 'G03') {
      const x = parseParam(args, 'X');
      const y = parseParam(args, 'Y');
      const z = parseParam(args, 'Z');
      const r = parseParam(args, 'R');
      if (x === null || y === null || r === null || r === 0) {
        ignoredLines.push({ lineNumber, text: rawTrimmed });
        continue;
      }
      if (!currentContour) {
        currentContour = {
          id: contours.length + 1,
          startPoint: { ...currentPos },
          segments: [],
        };
      }
      const nextPos = {
        x,
        y,
        z: z ?? currentPos.z,
      };
      currentContour.segments.push({
        type: cmd,
        from: { ...currentPos },
        to: nextPos,
        radius: r,
      });
      arcCount += 1;
      currentPos = nextPos;
      lastValidCmd = cmd;
    }
  }

  closeCurrentContour();

  return {
    contours,
    ignoredLines,
    duplicateG00Lines,
    hasEndMarker,
    stats: {
      totalLines: rawLines.filter((l) => l.trim().length > 0).length,
      parsedContours: contours.length,
      ignoredCount: ignoredLines.length,
      duplicateG00RemovedCount: duplicateG00Lines.length,
      arcCount,
    },
  };
}
