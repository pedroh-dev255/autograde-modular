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
  return examId.toLowerCase();
}

function getFiducialCenters(cv, source) {
  const gray = new cv.Mat();
  const binary = new cv.Mat();
  const cornerRegions = [
    { x: 0, y: 0, width: 0.34, height: 0.34, targetX: 0.034, targetY: 0.034 },
    { x: 0.66, y: 0, width: 0.34, height: 0.34, targetX: 0.966, targetY: 0.034 },
    { x: 0.66, y: 0.66, width: 0.34, height: 0.34, targetX: 0.966, targetY: 0.966 },
    { x: 0, y: 0.66, width: 0.34, height: 0.34, targetX: 0.034, targetY: 0.966 },
  ];
  const corners = [];
  try {
    cv.cvtColor(source, gray, cv.COLOR_RGBA2GRAY);
    cv.threshold(gray, binary, 120, 255, cv.THRESH_BINARY_INV);
    for (const region of cornerRegions) {
      const x = Math.floor(region.x * source.cols);
      const y = Math.floor(region.y * source.rows);
      const width = Math.max(1, Math.floor(region.width * source.cols));
      const height = Math.max(1, Math.floor(region.height * source.rows));
      const cornerImage = binary.roi(new cv.Rect(x, y, width, height));
      const contours = new cv.MatVector();
      const hierarchy = new cv.Mat();
      const candidates = [];
      try {
        cv.findContours(cornerImage, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
        for (let index = 0; index < contours.size(); index += 1) {
          const contour = contours.get(index);
          const approximation = new cv.Mat();
          try {
            const perimeter = cv.arcLength(contour, true);
            cv.approxPolyDP(contour, approximation, perimeter * 0.035, true);
            if (approximation.rows !== 4 || !cv.isContourConvex(approximation)) continue;
            const bounds = cv.boundingRect(approximation);
            const side = Math.min(bounds.width, bounds.height);
            const ratio = bounds.width / bounds.height;
            const extent = cv.contourArea(approximation) / (bounds.width * bounds.height);
            const relativeSize = side / Math.min(source.cols, source.rows);
            if (side >= 8 && ratio > 0.78 && ratio < 1.28 && extent > 0.72 && relativeSize > 0.008 && relativeSize < 0.09) {
              candidates.push({ x: x + bounds.x + bounds.width / 2, y: y + bounds.y + bounds.height / 2 });
            }
          } finally {
            approximation.delete();
            contour.delete();
          }
        }
        const nearest = candidates
          .map((point) => ({
            point,
            distance: Math.hypot(point.x / source.cols - region.targetX, point.y / source.rows - region.targetY),
          }))
          .sort((a, b) => a.distance - b.distance)[0];
        if (nearest && nearest.distance < 0.2) corners.push(nearest.point);
      } finally {
        cornerImage.delete();
        contours.delete();
        hierarchy.delete();
      }
    }
  } finally {
    gray.delete();
    binary.delete();
  }
  if (corners.length !== 4 || new Set(corners).size !== 4) {
    throw new Error("Não encontrei as quatro marcas de alinhamento. Enquadre o cartão inteiro, sem cortar os cantos.");
  }
  return corners;
}

function normalizeCard(cv, source, questionCount) {
  const sourceCorners = getFiducialCenters(cv, source);
  const pageHeight = 230 + Math.ceil(questionCount / 2) * 34;
  const sourcePoints = cv.matFromArray(4, 1, cv.CV_32FC2, sourceCorners.flatMap(({ x, y }) => [x, y]));
  const targetPoints = cv.matFromArray(4, 1, cv.CV_32FC2, [34, 34, 966, 34, 966, pageHeight - 34, 34, pageHeight - 34]);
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
  const examId = decodeExamId(data, info.width, info.height);
  return { examId, data, width: info.width, height: info.height };
}

async function readOmrAnswers(decoded, questionCount, optionCount) {
  const cv = await getOpenCv();
  const source = cv.matFromArray(decoded.height, decoded.width, cv.CV_8UC4, new Uint8Array(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength));
  let normalized;
  try {
    normalized = normalizeCard(cv, source, questionCount);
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
