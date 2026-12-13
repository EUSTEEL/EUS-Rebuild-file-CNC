import { formatSeYoungCoord } from './cncConstants.js';

/**
 * Bộ xuất (Generator) file .CNC chuẩn máy cắt SeYoung.
 * - Tọa độ tuyệt đối đúng 1 chữ số thập phân (không phát sinh "-0.0").
 * - Bật mỏ T01/T10, tắt mỏ T20/T02.
 * - G00/G01 có X.. Y.. Z0.0; G02/G03 có X.. Y.. R..
 * - Kết thúc bằng G00 X0.0 Y0.0 Z0.0 và M03.
 * - Đánh lại số thứ tự dòng N00, N01, ... và xuống dòng chuẩn CRLF.
 */

function formatN(index) {
  return `N${String(index).padStart(2, '0')}`;
}

/**
 * Sinh chuỗi nội dung file .CNC chuẩn SeYoung từ danh sách contour hoặc đối tượng chương trình.
 * @param {{ contours: Array } | Array} programOrContours
 * @returns {string} Nội dung file .CNC chuẩn SeYoung với CRLF.
 */
export function generateSeYoungCnc(programOrContours) {
  const contours = Array.isArray(programOrContours)
    ? programOrContours
    : programOrContours?.contours;

  if (!Array.isArray(contours)) {
    throw new TypeError('Dữ liệu đầu vào phải là chương trình CNC hoặc mảng contours.');
  }

  const commands = [];

  for (const contour of contours) {
    if (!contour || !Array.isArray(contour.segments) || contour.segments.length === 0) {
      continue;
    }

    const start = contour.startPoint ?? contour.segments[0].from;
    const startZ = start.z ?? 0;

    commands.push(
      `G00 X${formatSeYoungCoord(start.x)} Y${formatSeYoungCoord(start.y)} Z${formatSeYoungCoord(startZ)}`,
    );
    commands.push('T01');
    commands.push('T10');

    for (const seg of contour.segments) {
      if (seg.type === 'G01') {
        const z = seg.to.z ?? 0;
        commands.push(
          `G01 X${formatSeYoungCoord(seg.to.x)} Y${formatSeYoungCoord(seg.to.y)} Z${formatSeYoungCoord(z)}`,
        );
      } else if (seg.type === 'G02' || seg.type === 'G03') {
        commands.push(
          `${seg.type} X${formatSeYoungCoord(seg.to.x)} Y${formatSeYoungCoord(seg.to.y)} R${formatSeYoungCoord(seg.radius)}`,
        );
      }
    }

    commands.push('T20');
    commands.push('T02');
  }

  commands.push('G00 X0.0 Y0.0 Z0.0');
  commands.push('M03');

  const numberedLines = commands.map((cmd, index) => `${formatN(index)} ${cmd}`);
  return `${numberedLines.join('\r\n')}\r\n`;
}
