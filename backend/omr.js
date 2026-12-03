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
  const centerX = width / 2;
  const centerY = height / 2;
  const maxRadius = Math.hypot(width, height) / 2;
  const expansion = [0.12, 0.19, 0.28, 0.4, 0.54, 0.7, 0.9, 1.15];
  let invalidQr = false;

  for (const fraction of expansion) {
    const radius = maxRadius * fraction;
    const left = Math.max(0, Math.floor(centerX - radius));
    const top = Math.max(0, Math.floor(centerY - radius));
    const right = Math.min(width, Math.ceil(centerX + radius));
    const bottom = Math.min(height, Math.ceil(centerY + radius));
    const cropWidth = right - left;
    const cropHeight = bottom - top;
    const pixels = new Uint8ClampedArray(cropWidth * cropHeight * 4);
    for (let row = 0; row < cropHeight; row += 1) {
      const start = ((top + row) * width + left) * 4;
      pixels.set(data.subarray(start, start + cropWidth * 4), row * cropWidth * 4);
    }
    const result = jsQR(pixels, cropWidth, cropHeight, { inversionAttempts: "attemptBoth" });
    if (!result) continue;
    const [version, examId, ...extra] = result.data.split("|");
    if (version !== "FC1" || !/^[\da-f-]{36}$/i.test(examId) || extra.length) {
      invalidQr = true;
      continue;
    }
    const { topLeftCorner, topRightCorner, bottomRightCorner, bottomLeftCorner } = result.location;
    const qrCenter = {
      x: left + (topLeftCorner.x + topRightCorner.x + bottomRightCorner.x + bottomLeftCorner.x) / 4,
      y: top + (topLeftCorner.y + topRightCorner.y + bottomRightCorner.y + bottomLeftCorner.y) / 4,
    };
    const qrSide = (
      Math.hypot(topRightCorner.x - topLeftCorner.x, topRightCorner.y - topLeftCorner.y)
      + Math.hypot(bottomRightCorner.x - bottomLeftCorner.x, bottomRightCorner.y - bottomLeftCorner.y)
      + Math.hypot(bottomLeftCorner.x - topLeftCorner.x, bottomLeftCorner.y - topLeftCorner.y)
      + Math.hypot(bottomRightCorner.x - topRightCorner.x, bottomRightCorner.y - topRightCorner.y)
    ) / 4;
    return { examId: examId.toLowerCase(), qrCenter, qrSide };
  }
  if (invalidQr) throw new Error("O QR não pertence a um cartão Folha Clara válido.");
  throw new Error("Não encontrei o QR. Envie uma foto centralizada e mantenha o código inteiro visível.");
}

function makeAdaptiveBinary(cv, gray) {
  const minDimension = Math.min(gray.rows, gray.cols);
  let blockSize = Math.min(51, minDimension % 2 === 0 ? minDimension - 1 : minDimension);
  if (blockSize < 15) blockSize = Math.max(3, blockSize | 1);
  const binary = new cv.Mat();
  cv.adaptiveThreshold(gray, binary, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY_INV, blockSize, 7);
  return binary;
}

function decodeFiducialCode(cv, binary, candidate) {
  const pad = Math.max(3, Math.round(candidate.size * 0.12));
  const left = Math.max(0, Math.floor(candidate.x - candidate.size / 2 - pad));
  const top = Math.max(0, Math.floor(candidate.y - candidate.size / 2 - pad));
  const right = Math.min(binary.cols, Math.ceil(candidate.x + candidate.size / 2 + pad));
  const bottom = Math.min(binary.rows, Math.ceil(candidate.y + candidate.size / 2 + pad));
  if (right <= left || bottom <= top) return null;

  const patch = binary.roi(new cv.Rect(left, top, right - left, bottom - top));
  const contours = new cv.MatVector();
  const hierarchy = new cv.Mat();
  let code = null;
  try {
    cv.findContours(patch, contours, hierarchy, cv.RETR_TREE, cv.CHAIN_APPROX_SIMPLE);
    const expectedHoleArea = Math.PI * Math.pow(candidate.size * 2 / 56, 2);
    for (let index = 0; index < contours.size(); index += 1) {
      const contour = contours.get(index);
      const bounds = cv.boundingRect(contour);
      const centerX = left + bounds.x + bounds.width / 2;
      const centerY = top + bounds.y + bounds.height / 2;
      const area = cv.contourArea(contour);
      const distance = Math.hypot(centerX - candidate.x, centerY - candidate.y);
      try {
        if (distance > candidate.size * 0.43 || area < expectedHoleArea * 0.22 || area > expectedHoleArea * 4.5) continue;
        const perimeter = cv.arcLength(contour, true);
        const circularity = perimeter ? 4 * Math.PI * area / (perimeter * perimeter) : 0;
        if (circularity > 0.48) code = (code || 0) + 1;
      } finally {
        contour.delete();
      }
    }
  } finally {
    patch.delete();
    contours.delete();
    hierarchy.delete();
  }
  if (!code) return null;
  const codeCounts = [1, 6, 11, 16];
  const nearestCode = codeCounts
    .map((count, index) => ({ id: index + 1, distance: Math.abs(count - code) }))
    .sort((a, b) => a.distance - b.distance)[0];
  return nearestCode.distance <= 2 ? nearestCode.id : null;
}

function findMarkerCandidates(cv, binary, qrSide, offsetX, offsetY) {
  const contours = new cv.MatVector();
  const hierarchy = new cv.Mat();
  const candidates = [];
  try {
    cv.findContours(binary, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
    for (let index = 0; index < contours.size(); index += 1) {
      const contour = contours.get(index);
      const approximation = new cv.Mat();
      try {
        const area = cv.contourArea(contour);
        const perimeter = cv.arcLength(contour, true);
        if (!perimeter || area <= 0) continue;
        const equivalentDiameter = 2 * Math.sqrt(area / Math.PI);
        const qrRelativeSize = equivalentDiameter / qrSide;
        if (qrRelativeSize < 0.22 || qrRelativeSize > 0.78) continue;

        cv.approxPolyDP(contour, approximation, perimeter * 0.025, true);
        if (approximation.rows < 6 || approximation.rows > 24 || !cv.isContourConvex(approximation)) continue;
        const bounds = cv.boundingRect(approximation);
        const ratio = bounds.width / bounds.height;
        const circularity = 4 * Math.PI * area / (perimeter * perimeter);
        if (ratio < 0.48 || ratio > 2.08 || circularity < 0.48) continue;

        const moments = cv.moments(contour);
        if (!moments.m00) continue;
        const point = { x: offsetX + moments.m10 / moments.m00, y: offsetY + moments.m01 / moments.m00 };
        candidates.push({ ...point, size: equivalentDiameter, area });
      } finally {
        approximation.delete();
        contour.delete();
      }
    }
  } finally {
    contours.delete();
    hierarchy.delete();
  }
  return candidates;
}

function findFiducialsCenterOut(cv, gray, qr) {
  const centerX = gray.cols / 2;
  const centerY = gray.rows / 2;
  const maxRadius = Math.hypot(gray.cols, gray.rows) / 2;
  const expansion = [0.14, 0.22, 0.32, 0.46, 0.64, 0.84, 1.02];
  const found = new Map();

  for (const fraction of expansion) {
    const radius = maxRadius * fraction;
    const left = Math.max(0, Math.floor(centerX - radius));
    const top = Math.max(0, Math.floor(centerY - radius));
    const right = Math.min(gray.cols, Math.ceil(centerX + radius));
    const bottom = Math.min(gray.rows, Math.ceil(centerY + radius));
    const region = gray.roi(new cv.Rect(left, top, right - left, bottom - top));
    let binary;
    try {
      binary = makeAdaptiveBinary(cv, region);
      const candidates = findMarkerCandidates(cv, binary, qr.qrSide, left, top)
        .sort((a, b) => Math.hypot(a.x - centerX, a.y - centerY) - Math.hypot(b.x - centerX, b.y - centerY));
      for (const candidate of candidates) {
        const code = decodeFiducialCode(cv, binary, { ...candidate, x: candidate.x - left, y: candidate.y - top });
        if (!code) continue;
        const previous = found.get(code);
        if (previous && previous.distance <= candidate.distance) continue;
        found.set(code, {
          x: candidate.x,
          y: candidate.y,
          distance: Math.hypot(candidate.x - centerX, candidate.y - centerY),
        });
      }
    } finally {
      binary?.delete();
      region.delete();
    }
    if ([1, 2, 3, 4].every((code) => found.has(code))) {
      return [1, 2, 3, 4].map((code) => found.get(code));
    }
  }

  throw new Error("Não encontrei os quatro marcadores codificados. Centralize o cartão e mantenha os cantos visíveis.");
}

function getFiducialCenters(cv, source, qr) {
  const gray = new cv.Mat();
  try {
    cv.cvtColor(source, gray, cv.COLOR_RGBA2GRAY);
    return findFiducialsCenterOut(cv, gray, qr);
  } finally {
    gray.delete();
  }
}

function normalizeCard(cv, source, questionCount, qr) {
  const sourceCorners = getFiducialCenters(cv, source, qr);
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
