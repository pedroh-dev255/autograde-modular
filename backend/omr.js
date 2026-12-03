const jsQR = require("jsqr");
const sharp = require("sharp");

const LETTERS = ["A", "B", "C", "D", "E"];
const PAGE_WIDTH = 1000;
let cvPromise;

async function getOpenCv() {
  if (!cvPromise) {
    cvPromise = (async () => {
      let cv = require("@techstark/opencv-js");
      if (cv instanceof Promise) cv = await cv;
      else if (!cv.Mat) await new Promise((resolve) => { cv.onRuntimeInitialized = resolve; });
      return cv;
    })().catch((error) => {
      cvPromise = null;
      throw error;
    });
  }
  return cvPromise;
}

function decodeExamId(data, width, height) {
  const pixels = new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength);
  const result = jsQR(pixels, width, height, { inversionAttempts: "dontInvert" });
  if (!result) throw new Error("Não encontrei o QR. Envie uma imagem nítida com o cartão inteiro visível.");
  const [version, examId, ...extra] = result.data.split("|");
  if (version !== "FC1" || !/^[\da-f-]{36}$/i.test(examId) || extra.length) {
    throw new Error("O QR não pertence a um cartão Folha Clara válido.");
  }
  const { topLeftCorner, topRightCorner, bottomRightCorner, bottomLeftCorner } = result.location;
  const qrCenter = {
    x: (topLeftCorner.x + topRightCorner.x + bottomRightCorner.x + bottomLeftCorner.x) / 4,
    y: (topLeftCorner.y + topRightCorner.y + bottomRightCorner.y + bottomLeftCorner.y) / 4,
  };
  const qrSide = (
    Math.hypot(topRightCorner.x - topLeftCorner.x, topRightCorner.y - topLeftCorner.y)
    + Math.hypot(bottomRightCorner.x - bottomLeftCorner.x, bottomRightCorner.y - bottomLeftCorner.y)
    + Math.hypot(bottomLeftCorner.x - topLeftCorner.x, bottomLeftCorner.y - topLeftCorner.y)
    + Math.hypot(bottomRightCorner.x - topRightCorner.x, bottomRightCorner.y - topRightCorner.y)
  ) / 4;
  return { examId: examId.toLowerCase(), qrCenter, qrSide };
}

function getFiducialCenters(cv, source, qr, questionCount) {
  const gray = new cv.Mat();
  const binary = new cv.Mat();
  const candidates = [];
  const contours = new cv.MatVector();
  const hierarchy = new cv.Mat();
  try {
    cv.cvtColor(source, gray, cv.COLOR_RGBA2GRAY);
    cv.threshold(gray, binary, 120, 255, cv.THRESH_BINARY_INV);
    cv.findContours(binary, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
    for (let index = 0; index < contours.size(); index += 1) {
      const contour = contours.get(index);
      const approximation = new cv.Mat();
      try {
        const perimeter = cv.arcLength(contour, true);
        if (!perimeter) continue;
        cv.approxPolyDP(contour, approximation, perimeter * 0.018, true);
        if (approximation.rows < 6 || approximation.rows > 20 || !cv.isContourConvex(approximation)) continue;
        const bounds = cv.boundingRect(approximation);
        const side = Math.sqrt(cv.contourArea(approximation));
        const ratio = bounds.width / bounds.height;
        const circularity = 4 * Math.PI * cv.contourArea(contour) / (perimeter * perimeter);
        const qrRelativeSize = side / qr.qrSide;
        if (ratio > 0.58 && ratio < 1.72 && circularity > 0.62 && qrRelativeSize > 0.27 && qrRelativeSize < 0.72) {
          candidates.push({
            x: bounds.x + bounds.width / 2,
            y: bounds.y + bounds.height / 2,
            size: side,
          });
        }
      } finally {
        approximation.delete();
        contour.delete();
      }
    }
  } finally {
    gray.delete();
    binary.delete();
    contours.delete();
    hierarchy.delete();
  }

  candidates.sort((a, b) => b.size - a.size);
  const corners = candidates.slice(0, 4);
  if (corners.length !== 4) {
    throw new Error("Não encontrei as quatro guias circulares. Afaste a câmera um pouco e mantenha os cantos visíveis.");
  }
  const center = corners.reduce((sum, point) => ({ x: sum.x + point.x / 4, y: sum.y + point.y / 4 }), { x: 0, y: 0 });
  const cyclic = corners.sort((a, b) => Math.atan2(a.y - center.y, a.x - center.x) - Math.atan2(b.y - center.y, b.x - center.x));
  const pageHeight = 230 + Math.ceil(questionCount / 2) * 34;
  const targetCorners = [[32, 32], [968, 32], [968, pageHeight - 32], [32, pageHeight - 32]];
  const expectedQr = { x: 164, y: 99 };
  let bestOrder = null;
  let bestDistance = Infinity;

  for (let reverse = 0; reverse < 2; reverse += 1) {
    for (let offset = 0; offset < 4; offset += 1) {
      const order = Array.from({ length: 4 }, (_, index) => {
        const cyclicIndex = reverse ? (offset - index + 8) % 4 : (offset + index) % 4;
        return cyclic[cyclicIndex];
      });
      const sourcePoints = cv.matFromArray(4, 1, cv.CV_32FC2, order.flatMap(({ x, y }) => [x, y]));
      const targetPoints = cv.matFromArray(4, 1, cv.CV_32FC2, targetCorners.flat());
      let transform;
      try {
        transform = cv.getPerspectiveTransform(sourcePoints, targetPoints);
        const h00 = transform.doubleAt(0, 0);
        const h01 = transform.doubleAt(0, 1);
        const h02 = transform.doubleAt(0, 2);
        const h10 = transform.doubleAt(1, 0);
        const h11 = transform.doubleAt(1, 1);
        const h12 = transform.doubleAt(1, 2);
        const h20 = transform.doubleAt(2, 0);
        const h21 = transform.doubleAt(2, 1);
        const h22 = transform.doubleAt(2, 2);
        const denominator = h20 * qr.qrCenter.x + h21 * qr.qrCenter.y + h22;
        const mappedQr = {
          x: (h00 * qr.qrCenter.x + h01 * qr.qrCenter.y + h02) / denominator,
          y: (h10 * qr.qrCenter.x + h11 * qr.qrCenter.y + h12) / denominator,
        };
        const distance = Math.hypot(mappedQr.x - expectedQr.x, mappedQr.y - expectedQr.y);
        if (distance < bestDistance) {
          bestDistance = distance;
          bestOrder = order;
        }
      } finally {
        sourcePoints.delete();
        targetPoints.delete();
        transform?.delete();
      }
    }
  }
  if (!bestOrder || bestDistance > PAGE_WIDTH * 0.16) {
    throw new Error("Não consegui orientar o cartão. Fotografe-o inteiro, sem objetos cobrindo o QR.");
  }
  return bestOrder;
}

function normalizeCard(cv, source, questionCount, qr) {
  const sourceCorners = getFiducialCenters(cv, source, qr, questionCount);
  const pageHeight = 230 + Math.ceil(questionCount / 2) * 34;
  const sourcePoints = cv.matFromArray(4, 1, cv.CV_32FC2, sourceCorners.flatMap(({ x, y }) => [x, y]));
  const targetPoints = cv.matFromArray(4, 1, cv.CV_32FC2, [32, 32, 968, 32, 968, pageHeight - 32, 32, pageHeight - 32]);
  const transform = cv.getPerspectiveTransform(sourcePoints, targetPoints);
  const normalized = new cv.Mat();
  try {
    cv.warpPerspective(source, normalized, transform, new cv.Size(PAGE_WIDTH, pageHeight), cv.INTER_LINEAR, cv.BORDER_CONSTANT, new cv.Scalar(255, 255, 255, 255));
    return normalized;
  } finally {
    sourcePoints.delete();
    targetPoints.delete();
    transform.delete();
  }
}

function readAnswers(cv, normalized, questionCount, optionCount) {
  const gray = new cv.Mat();
  const detected = [];
  const rows = Math.ceil(questionCount / 2);
  try {
    cv.cvtColor(normalized, gray, cv.COLOR_RGBA2GRAY);
    for (let index = 0; index < questionCount; index += 1) {
      const column = index < rows ? 0 : 1;
      const row = index % rows;
      const columnStart = column === 0 ? 70 : 520;
      const scores = [];
      for (let option = 0; option < optionCount; option += 1) {
        const centerX = columnStart + 90 + option * 42;
        const centerY = 190 + row * 34;
        let dark = 0;
        let total = 0;
        for (let offsetY = -6; offsetY <= 6; offsetY += 1) {
          for (let offsetX = -6; offsetX <= 6; offsetX += 1) {
            if (offsetX * offsetX + offsetY * offsetY > 36) continue;
            total += 1;
            if (gray.ucharAt(Math.round(centerY + offsetY), Math.round(centerX + offsetX)) < 145) dark += 1;
          }
        }
        scores.push(dark / total);
      }
      const ranked = scores.map((score, option) => ({ score, option })).sort((a, b) => b.score - a.score);
      const marked = ranked.filter((entry) => entry.score >= 0.2);
      if (marked.length > 1) detected.push({ value: null, status: "double" });
      else if (ranked[0].score < 0.2) detected.push({ value: null, status: "blank" });
      else detected.push({ value: LETTERS[ranked[0].option], status: "marked" });
    }
  } finally {
    gray.delete();
  }
  return detected;
}

async function decodeOmrImage(imageBuffer) {
  const decoded = await sharp(imageBuffer, { limitInputPixels: 20_000_000, failOn: "error" })
    .rotate()
    .resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { data, info } = decoded;
  const qr = decodeExamId(data, info.width, info.height);
  return { ...qr, data, width: info.width, height: info.height };
}

async function readOmrAnswers(decoded, questionCount, optionCount) {
  const cv = await getOpenCv();
  const source = cv.matFromArray(decoded.height, decoded.width, cv.CV_8UC4, new Uint8Array(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength));
  let normalized;
  try {
    normalized = normalizeCard(cv, source, questionCount, decoded);
  } finally {
    source.delete();
  }
  try {
    return readAnswers(cv, normalized, questionCount, optionCount);
  } finally {
    normalized.delete();
  }
}

module.exports = { decodeOmrImage, readOmrAnswers };
