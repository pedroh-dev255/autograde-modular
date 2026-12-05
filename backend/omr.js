const jsQR = require("jsqr");
const sharp = require("sharp");

const LETTERS = ["A", "B", "C", "D", "E"];
const PAGE_WIDTH = 1000;
const QR_ANCHORS = [{ x: 164, y: 99 }, { x: 500, y: 99 }];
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

function sampleDisk(gray, x, y, radius) {
  let total = 0;
  let count = 0;
  for (let offsetY = -radius; offsetY <= radius; offsetY += 1) {
    for (let offsetX = -radius; offsetX <= radius; offsetX += 1) {
      if (offsetX * offsetX + offsetY * offsetY > radius * radius) continue;
      const sampleX = Math.round(x + offsetX);
      const sampleY = Math.round(y + offsetY);
      if (sampleX < 0 || sampleY < 0 || sampleX >= gray.cols || sampleY >= gray.rows) continue;
      total += gray.ucharAt(sampleY, sampleX);
      count += 1;
    }
  }
  return count ? total / count : 0;
}

function decodeFiducialCode(cv, gray, candidate) {
  const holeCenterRadius = candidate.size * 18 / 56;
  const sampleRadius = Math.max(1, Math.round(candidate.size * 1.5 / 56));
  const ringRadius = Math.max(sampleRadius + 2, Math.round(candidate.size * 0.43));
  let code = 0;
  for (let dot = 0; dot < 18; dot += 1) {
    const angle = -Math.PI / 2 + dot * Math.PI * 2 / 18;
    const centerX = candidate.x + Math.cos(angle) * holeCenterRadius;
    const centerY = candidate.y + Math.sin(angle) * holeCenterRadius;
    const centerBrightness = sampleDisk(gray, centerX, centerY, sampleRadius);
    const backgroundBrightness = sampleDisk(gray, candidate.x + Math.cos(angle) * ringRadius, candidate.y + Math.sin(angle) * ringRadius, sampleRadius);
    if (centerBrightness - backgroundBrightness >= 32) code += 1;
  }
  if (!code) return null;
  const codeCounts = [1, 6, 11, 16];
  const nearestCode = codeCounts
    .map((count, index) => ({ id: index + 1, distance: Math.abs(count - code) }))
    .sort((a, b) => a.distance - b.distance)[0];
  return nearestCode.distance <= 2 ? nearestCode.id : null;
}

function findMarkerCandidates(cv, binary, qrSide, offsetX, offsetY, qrCenter) {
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
        if (qrRelativeSize < 0.1 || qrRelativeSize > 0.78) continue;
        cv.approxPolyDP(contour, approximation, perimeter * 0.025, true);
        if (approximation.rows < 4 || approximation.rows > 24 || !cv.isContourConvex(approximation)) continue;
        const bounds = cv.boundingRect(approximation);
        const ratio = bounds.width / bounds.height;
        const circularity = 4 * Math.PI * area / (perimeter * perimeter);
        const extent = area / (bounds.width * bounds.height);
        const isCodedMarker = approximation.rows >= 5 && ratio >= 0.45 && ratio <= 2.2 && circularity >= 0.30;
        const isLegacySquare = approximation.rows === 4 && ratio >= 0.72 && ratio <= 1.38 && extent >= 0.72;
        if (!isCodedMarker && !isLegacySquare) continue;
        if (isCodedMarker && (qrRelativeSize < 0.18 || qrRelativeSize > 0.72)) continue;
        const moments = cv.moments(contour);
        if (!moments.m00) continue;
        const cx = offsetX + moments.m10 / moments.m00;
        const cy = offsetY + moments.m01 / moments.m00;
        if (qrCenter && Math.hypot(cx - qrCenter.x, cy - qrCenter.y) < 1.1 * qrSide) continue;
        candidates.push({
          x: cx,
          y: cy,
          size: equivalentDiameter,
          legacySquare: isLegacySquare,
        });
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

function getMarkerTargets(questionCount) {
  const pageHeight = 230 + Math.ceil(questionCount / 2) * 34;
  return [[32, 32], [968, 32], [968, pageHeight - 32], [32, pageHeight - 32]];
}

function chooseQrAnchor(markerEntries, markerTargets, qr) {
  return QR_ANCHORS.map((qrAnchor) => {
    const errors = markerEntries.map(([code, marker]) => {
      const [targetX, targetY] = markerTargets[code - 1];
      const observed = Math.hypot(marker.x - qr.qrCenter.x, marker.y - qr.qrCenter.y) / qr.qrSide;
      const expected = Math.hypot(targetX - qrAnchor.x, targetY - qrAnchor.y) / 128;
      return Math.abs(Math.log(Math.max(0.01, observed / expected)));
    });
    return { qrAnchor, error: errors.reduce((sum, value) => sum + value, 0) / errors.length };
  }).sort((a, b) => a.error - b.error)[0];
}

function alignCodedMarkers(cv, found, qr, markerTargets, pageHeight) {
  const entries = [...found.entries()].sort(([a], [b]) => a - b);
  const targets = entries.map(([code]) => markerTargets[code - 1]);
  if (entries.length === 4) {
    const sourcePoints = cv.matFromArray(4, 1, cv.CV_32FC2, entries.map(([, point]) => [point.x, point.y]).flat());
    const targetPoints = cv.matFromArray(4, 1, cv.CV_32FC2, targets.flat());
    const transform = cv.getPerspectiveTransform(sourcePoints, targetPoints);
    try {
      const denominator = transform.doubleAt(2, 0) * qr.qrCenter.x + transform.doubleAt(2, 1) * qr.qrCenter.y + transform.doubleAt(2, 2);
      if (Math.abs(denominator) < 1e-8) return null;
      const mappedQr = {
        x: (transform.doubleAt(0, 0) * qr.qrCenter.x + transform.doubleAt(0, 1) * qr.qrCenter.y + transform.doubleAt(0, 2)) / denominator,
        y: (transform.doubleAt(1, 0) * qr.qrCenter.x + transform.doubleAt(1, 1) * qr.qrCenter.y + transform.doubleAt(1, 2)) / denominator,
      };
      const anchor = QR_ANCHORS.map((qrAnchor) => ({
        qrAnchor,
        error: Math.hypot(mappedQr.x - qrAnchor.x, mappedQr.y - qrAnchor.y),
      })).sort((a, b) => a.error - b.error)[0];
      if (anchor.error > PAGE_WIDTH * 0.18) return null;
      return { source: entries.map(([, marker]) => marker), target: targets.map(([x, y]) => ({ x, y })) };
    } finally {
      sourcePoints.delete();
      targetPoints.delete();
      transform.delete();
    }
  }

  const anchor = chooseQrAnchor(entries, markerTargets, qr);
  if (!anchor || anchor.error > 0.62) return null;
  return {
    source: [...entries.map(([, marker]) => marker), qr.qrCenter],
    target: [...targets.map(([x, y]) => ({ x, y })), anchor.qrAnchor],
  };
}

function scoreAlignment(cv, gray, alignment, questionCount) {
  const sourcePoints = cv.matFromArray(4, 1, cv.CV_32FC2, alignment.source.flatMap(({ x, y }) => [x, y]));
  const targetPoints = cv.matFromArray(4, 1, cv.CV_32FC2, alignment.target.flatMap(({ x, y }) => [x, y]));
  const transform = cv.getPerspectiveTransform(sourcePoints, targetPoints);
  const warped = new cv.Mat();
  const pageHeight = 230 + Math.ceil(questionCount / 2) * 34;
  try {
    cv.warpPerspective(gray, warped, transform, new cv.Size(PAGE_WIDTH, pageHeight), cv.INTER_LINEAR, cv.BORDER_CONSTANT, new cv.Scalar(255));
    const rows = Math.ceil(questionCount / 2);
    let score = 0;
    for (let index = 0; index < questionCount; index += 1) {
      const column = index < rows ? 0 : 1;
      const row = index % rows;
      const columnStart = column === 0 ? 70 : 520;
      const scores = [];
      for (let option = 0; option < 5; option += 1) {
        const cx = columnStart + 90 + option * 42;
        const cy = 190 + row * 34;
        let dark = 0;
        let samples = 0;
        for (let dy = -6; dy <= 6; dy += 1) {
          for (let dx = -6; dx <= 6; dx += 1) {
            if (dx * dx + dy * dy > 36) continue;
            samples += 1;
            if (warped.ucharAt(cy + dy, cx + dx) < 145) dark += 1;
          }
        }
        scores.push(dark / samples);
      }
      scores.sort((a, b) => b - a);
      if (scores[0] >= 0.2) score += Math.max(0, scores[0] - scores[1] * 1.25);
    }
    return score;
  } finally {
    sourcePoints.delete();
    targetPoints.delete();
    transform.delete();
    warped.delete();
  }
}

function findFiducialsCenterOut(cv, gray, qr, questionCount) {
  const centerX = gray.cols / 2;
  const centerY = gray.rows / 2;
  const maxRadius = Math.hypot(gray.cols, gray.rows) / 2;
  const expansion = [0.14, 0.22, 0.32, 0.46, 0.64, 0.84, 1.02];
  const found = new Map();
  const legacyCandidates = [];
  const allCandidates = [];
  const markerTargets = getMarkerTargets(questionCount);

  for (const fraction of expansion) {
    const radius = maxRadius * fraction;
    const left = Math.max(0, Math.floor(centerX - radius));
    const top = Math.max(0, Math.floor(centerY - radius));
    const right = Math.min(gray.cols, Math.ceil(centerX + radius));
    const bottom = Math.min(gray.rows, Math.ceil(centerY + radius));
    const region = gray.roi(new cv.Rect(left, top, right - left, bottom - top));
    let binary;
    let otsuBinary;
    try {
      binary = makeAdaptiveBinary(cv, region);
      otsuBinary = new cv.Mat();
      cv.threshold(region, otsuBinary, 0, 255, cv.THRESH_BINARY_INV | cv.THRESH_OTSU);
      const candidates = [
        ...findMarkerCandidates(cv, binary, qr.qrSide, left, top, qr.qrCenter),
        ...findMarkerCandidates(cv, otsuBinary, qr.qrSide, left, top, qr.qrCenter),
      ].sort((a, b) => Math.hypot(a.x - centerX, a.y - centerY) - Math.hypot(b.x - centerX, b.y - centerY));
      for (const candidate of candidates) {
        if (candidate.legacySquare && candidate.size / qr.qrSide >= 0.11 && candidate.size / qr.qrSide <= 0.3) {
          const duplicate = legacyCandidates.some((point) => Math.hypot(point.x - candidate.x, point.y - candidate.y) < candidate.size * 0.4);
          if (!duplicate) legacyCandidates.push(candidate);
        }
        if (candidate.size / qr.qrSide >= 0.2 && candidate.size / qr.qrSide <= 0.78) {
          allCandidates.push(candidate);
        }
        const code = decodeFiducialCode(cv, region, { ...candidate, x: candidate.x - left, y: candidate.y - top });
        if (!code) continue;
        const codeCandidates = found.get(code) || [];
        const duplicate = codeCandidates.some((point) => Math.hypot(point.x - candidate.x, point.y - candidate.y) < candidate.size * 0.4);
        if (!duplicate) {
          codeCandidates.push({ x: candidate.x, y: candidate.y, distance: Math.hypot(candidate.x - centerX, candidate.y - centerY) });
          codeCandidates.sort((a, b) => a.distance - b.distance);
          found.set(code, codeCandidates.slice(0, 10));
        }
      }
    } finally {
      binary?.delete();
      otsuBinary?.delete();
      region.delete();
    }
  }

  // Guias circulares podem perder os contornos dos furos em fotos de tela.
  const guideCircles = new cv.Mat();
  try {
    cv.HoughCircles(gray, guideCircles, cv.HOUGH_GRADIENT, 1, 40, 100, 22, 16, 34);
    const values = guideCircles.data32F || [];
    for (let index = 0; index + 2 < values.length; index += 3) {
      const candidate = { x: values[index], y: values[index + 1], size: values[index + 2] * 2, legacySquare: false };
      if (candidate.size / qr.qrSide < 0.2 || candidate.size / qr.qrSide > 0.78) continue;
      if (qr.qrCenter && Math.hypot(candidate.x - qr.qrCenter.x, candidate.y - qr.qrCenter.y) < 1.1 * qr.qrSide) continue;
      allCandidates.push(candidate);
    }
  } finally {
    guideCircles.delete();
  }

  // Deduplicar candidatos (mesmo ponto pode aparecer em múltiplas expansões de raio)
  const uniqueCandidates = allCandidates.filter((p, index, self) =>
    index === self.findIndex((q) => Math.hypot(q.x - p.x, q.y - p.y) < 5)
  );
  const positionCandidates = questionCount >= 16
    ? uniqueCandidates.filter((candidate) => candidate.size / qr.qrSide >= 0.25 && candidate.size / qr.qrSide <= 0.62)
    : uniqueCandidates;
  const findByQr = () => findMarkersByQrReference(cv, uniqueCandidates, qr, markerTargets, gray.cols, gray.rows);
  const findByPosition = () => positionCandidates.length >= 4
    ? findCornersByPosition(cv, positionCandidates, qr, markerTargets, gray.cols, gray.rows)
    : null;
  let preferred = null;
  // Cartões maiores têm grade fixa; usar a busca geométrica antes de testar ancoragens alternativas.
  if (questionCount >= 16) {
    const positioned = findByPosition();
    if (positioned) preferred = positioned;
  }
  const byQr = findByQr();
  const positioned = findByPosition();
  if (!preferred && byQr) preferred = byQr;
  const alternatives = [preferred, byQr, positioned].filter((alignment, index, all) => alignment && all.indexOf(alignment) === index);
  if (alternatives.length > 1) {
    const ranked = alternatives
      .map((alignment) => ({ alignment, score: scoreAlignment(cv, gray, alignment, questionCount) }))
      .sort((a, b) => b.score - a.score);
    if (ranked[0].score > 0.25) return ranked[0].alignment;
  }
  if (preferred) return preferred;
  if (byQr) return byQr;
  if (positioned) return positioned;
  // Códigos redundantes recuperam alinhamentos com uma guia ausente.
  const coded = chooseCodedMarkerSet(cv, found, qr, markerTargets);
  if (coded) return coded;
  const legacyCorners = recoverLegacyCorners(cv, legacyCandidates, qr, gray.cols, questionCount);
  if (legacyCorners) return { source: legacyCorners, target: markerTargets.map(([x, y]) => ({ x, y })) };
  throw new Error("Não encontrei um conjunto confiável de guias. Centralize o cartão e mantenha os cantos visíveis.");
}

function findCornersByPosition(cv, candidates, qr, markerTargets, imageWidth, imageHeight) {
  if (candidates.length < 4) return null;
  const pageHeight = markerTargets[2][1] + 32;
  const orderedTargets = markerTargets.map(([x, y]) => ({ x, y }));
  const tgtArea = polygonArea(orderedTargets);
  const cx = imageWidth / 2;
  const cy = imageHeight / 2;

  // Usar os candidatos mais distantes do centro (os cantos verdadeiros estão nas extremidades)
  const sorted = [...candidates].sort((a, b) => Math.hypot(b.x - cx, b.y - cy) - Math.hypot(a.x - cx, a.y - cy));
  const topCandidates = sorted.slice(0, Math.min(12, sorted.length));

  let best = null;
  let bestScore = Infinity;

  // Tentar todas as combinações de 4 pontos entre os top candidatos
  for (let i = 0; i < topCandidates.length; i += 1) {
    for (let j = i + 1; j < topCandidates.length; j += 1) {
      for (let k = j + 1; k < topCandidates.length; k += 1) {
        for (let l = k + 1; l < topCandidates.length; l += 1) {
          const pts = [topCandidates[i], topCandidates[j], topCandidates[k], topCandidates[l]];
          // Ordenar por ângulo em torno do centroide
          const c4x = pts.reduce((s, p) => s + p.x, 0) / 4;
          const c4y = pts.reduce((s, p) => s + p.y, 0) / 4;
          const circular = [...pts].sort((a, b) =>
            Math.atan2(a.y - c4y, a.x - c4x) - Math.atan2(b.y - c4y, b.x - c4x)
          );
          const srcArea = polygonArea(circular);
          const areaRatio = srcArea / Math.max(tgtArea, 1);
          if (areaRatio < 0.25 || areaRatio > 4.0) continue;
          const areaScore = Math.abs(Math.log(areaRatio));
          const centerDist = Math.hypot(c4x - cx, c4y - cy);
          const baseScore = areaScore + centerDist * 0.001;

          // Experimente as oito orientações dos cantos; o QR escolhe a orientação correta.
          for (let reversed = 0; reversed < 2; reversed += 1) {
            const ring = reversed ? [...circular].reverse() : circular;
            for (let start = 0; start < 4; start += 1) {
              const ordered = ring.slice(start).concat(ring.slice(0, start));
              const sourcePoints = cv.matFromArray(4, 1, cv.CV_32FC2, ordered.flatMap(({ x, y }) => [x, y]));
              const targetPoints = cv.matFromArray(4, 1, cv.CV_32FC2, orderedTargets.flatMap(({ x, y }) => [x, y]));
              let transform;
              try {
                transform = cv.getPerspectiveTransform(sourcePoints, targetPoints);
                const denominator = transform.doubleAt(2, 0) * qr.qrCenter.x
                  + transform.doubleAt(2, 1) * qr.qrCenter.y + transform.doubleAt(2, 2);
                if (Math.abs(denominator) < 1e-8) continue;
                const mapped = {
                  x: (transform.doubleAt(0, 0) * qr.qrCenter.x + transform.doubleAt(0, 1) * qr.qrCenter.y + transform.doubleAt(0, 2)) / denominator,
                  y: (transform.doubleAt(1, 0) * qr.qrCenter.x + transform.doubleAt(1, 1) * qr.qrCenter.y + transform.doubleAt(1, 2)) / denominator,
                };
                const qrError = Math.min(...QR_ANCHORS.map((anchor) => Math.hypot(mapped.x - anchor.x, mapped.y - anchor.y)));
                const score = baseScore + qrError / PAGE_WIDTH;
                if (qrError < PAGE_WIDTH * 0.08 && score < bestScore) {
                  bestScore = score;
                  best = { source: ordered, target: orderedTargets };
                }
              } finally {
                sourcePoints.delete();
                targetPoints.delete();
                transform?.delete();
              }
            }
          }
        }
      }
    }
  }

  return best;
}

function findMarkersByQrReference(cv, candidates, qr, markerTargets, imageWidth, imageHeight) {
  if (candidates.length < 1) return null;
  const pageHeight = markerTargets[2][1] + 32;
  const scaleCandidates = [0.5, 0.65, 0.7, 0.8, 0.85, 0.9, 0.95, 1, 1.1, 1.2, 1.5, qr.qrSide / 128];
  if (qr.qrSide > 138) scaleCandidates.push(1.4);
  const scales = [...new Set(scaleCandidates)];
  let best = null;
  const targetArea = polygonArea(markerTargets.map(([x, y]) => ({ x, y })));
  for (const qrAnchor of QR_ANCHORS) {
    const markerOffsets = markerTargets.map(([x, y]) => ({ x: x - qrAnchor.x, y: y - qrAnchor.y }));
    for (const scale of scales) {
      const searchRadius = 72 * scale;
      const selected = [];
      const used = new Set();
      let totalError = 0;
      let valid = true;
      for (let index = 0; index < markerOffsets.length; index += 1) {
        const expectedX = qr.qrCenter.x + markerOffsets[index].x * scale;
        const expectedY = qr.qrCenter.y + markerOffsets[index].y * scale;
        let nearest = null;
        let nearestDistance = Infinity;
        for (const candidate of candidates) {
          const ratio = candidate.size / qr.qrSide;
          if (ratio < 0.2 || ratio > 0.9 || used.has(candidate)) continue;
          const distance = Math.hypot(candidate.x - expectedX, candidate.y - expectedY);
          if (distance < nearestDistance) { nearest = candidate; nearestDistance = distance; }
        }
        if (!nearest || nearestDistance > searchRadius) { valid = false; break; }
        selected.push(nearest);
        used.add(nearest);
        totalError += nearestDistance / searchRadius;
      }
      if (!valid) continue;
      const areaRatio = polygonArea(selected) / Math.max(targetArea, 1);
      if (areaRatio < 0.25 || areaRatio > 4) continue;
      const sourcePoints = cv.matFromArray(4, 1, cv.CV_32FC2, selected.flatMap(({ x, y }) => [x, y]));
      const targetPoints = cv.matFromArray(4, 1, cv.CV_32FC2, markerTargets.flatMap(([x, y]) => [x, y]));
      let transform;
      let qrError = Infinity;
      try {
        transform = cv.getPerspectiveTransform(sourcePoints, targetPoints);
        const denominator = transform.doubleAt(2, 0) * qr.qrCenter.x
          + transform.doubleAt(2, 1) * qr.qrCenter.y + transform.doubleAt(2, 2);
        if (Math.abs(denominator) > 1e-8) {
          const mappedX = (transform.doubleAt(0, 0) * qr.qrCenter.x + transform.doubleAt(0, 1) * qr.qrCenter.y + transform.doubleAt(0, 2)) / denominator;
          const mappedY = (transform.doubleAt(1, 0) * qr.qrCenter.x + transform.doubleAt(1, 1) * qr.qrCenter.y + transform.doubleAt(1, 2)) / denominator;
          qrError = Math.hypot(mappedX - qrAnchor.x, mappedY - qrAnchor.y);
        }
      } finally {
        sourcePoints.delete();
        targetPoints.delete();
        transform?.delete();
      }
      if (qrError > PAGE_WIDTH * 0.12) continue;
      const score = totalError + Math.abs(Math.log(areaRatio)) * 0.2 + qrError / PAGE_WIDTH;
      if (!best || score < best.score) {
        best = {
          score,
          aligned: {
            source: selected,
            target: markerTargets.map(([x, y]) => ({ x, y })),
          },
        };
      }
    }
  }
  return best?.score < 2.2 ? best.aligned : null;
}

const polygonArea = (pts) => {
  let area = 0;
  for (let i = 0; i < pts.length; i += 1) {
    const next = pts[(i + 1) % pts.length];
    area += pts[i].x * next.y - next.x * pts[i].y;
  }
  return Math.abs(area) / 2;
};

function chooseCodedMarkerSet(cv, candidatesByCode, qr, markerTargets) {
  const codeIds = [...candidatesByCode.keys()];
  let best = null;
  const targetArea = polygonArea(markerTargets.map(([x, y]) => ({ x, y })));
  const evaluateSet = (codes) => {
    const choosePoints = (index, selected) => {
      if (index === codes.length) {
        const aligned = alignCodedMarkers(cv, new Map(selected), qr, markerTargets);
        if (!aligned) return;
        const anchorScore = selected.length === 4
          ? 0
          : chooseQrAnchor(selected, markerTargets, qr).error;
        let areaPenalty = 0;
        if (selected.length === 4) {
          const srcArea = polygonArea(selected.map(([, p]) => p));
          const areaRatio = srcArea / Math.max(targetArea, 1);
          if (areaRatio < 0.3 || areaRatio > 3.0) return;
          areaPenalty = Math.abs(Math.log(areaRatio)) * 0.5;
        }
        const score = anchorScore + (selected.length === 3 ? 0.08 : 0) + areaPenalty;
        if (!best || score < best.score) best = { score, aligned };
        return;
      }
      const code = codes[index];
      for (const point of candidatesByCode.get(code) || []) {
        choosePoints(index + 1, [...selected, [code, point]]);
      }
    };
    choosePoints(0, []);
  };
  const chooseCodes = (count, start = 0, selected = []) => {
    if (selected.length === count) {
      evaluateSet(selected);
      return;
    }
    for (let index = start; index < codeIds.length; index += 1) {
      chooseCodes(count, index + 1, [...selected, codeIds[index]]);
    }
  };
  for (const count of [4, 3]) {
    chooseCodes(count);
    if (best) return best.aligned;
  }
  return null;
}

function recoverLegacyCorners(cv, candidates, qr, imageWidth, questionCount) {
  const pageHeight = 230 + Math.ceil(questionCount / 2) * 34;
  const targetCorners = [[32, 32], [968, 32], [968, pageHeight - 32], [32, pageHeight - 32]];
  const targetQrAnchors = [{ x: 500, y: 99 }, { x: 164, y: 99 }];
  const sized = candidates
    .map((point) => ({ ...point, ratio: point.size / qr.qrSide }))
    .filter((point) => point.ratio >= 0.11 && point.ratio <= 0.3)
    .sort((a, b) => Math.abs(a.ratio - 0.19) - Math.abs(b.ratio - 0.19))
    .slice(0, 12);
  if (sized.length < 4) return null;

  let bestOrder = null;
  let bestDistance = Infinity;
  const choose = (start, selected) => {
    if (selected.length === 4) {
      for (const order of permutations(selected)) {
        const signedArea = order.reduce((sum, point, index) => {
          const next = order[(index + 1) % order.length];
          return sum + point.x * next.y - next.x * point.y;
        }, 0);
        if (signedArea <= 0) continue;
        const sourcePoints = cv.matFromArray(4, 1, cv.CV_32FC2, order.flatMap(({ x, y }) => [x, y]));
        const targetPoints = cv.matFromArray(4, 1, cv.CV_32FC2, targetCorners.flat());
        let transform;
        try {
          transform = cv.getPerspectiveTransform(sourcePoints, targetPoints);
          const denominator = transform.doubleAt(2, 0) * qr.qrCenter.x
            + transform.doubleAt(2, 1) * qr.qrCenter.y + transform.doubleAt(2, 2);
          if (Math.abs(denominator) < 1e-8) continue;
          const mapped = {
            x: (transform.doubleAt(0, 0) * qr.qrCenter.x + transform.doubleAt(0, 1) * qr.qrCenter.y + transform.doubleAt(0, 2)) / denominator,
            y: (transform.doubleAt(1, 0) * qr.qrCenter.x + transform.doubleAt(1, 1) * qr.qrCenter.y + transform.doubleAt(1, 2)) / denominator,
          };
          const distance = Math.min(...targetQrAnchors.map((anchor) => Math.hypot(mapped.x - anchor.x, mapped.y - anchor.y)));
          if (distance < bestDistance) {
            bestDistance = distance;
            bestOrder = order;
          }
        } finally {
          sourcePoints.delete();
          targetPoints.delete();
          transform?.delete();
        }
        return;
      }
      for (let index = start; index < sized.length; index += 1) {
        choose(index + 1, [...selected, sized[index]]);
      }
    };
    choose(0, []);
    return bestDistance <= imageWidth * 0.055 ? bestOrder : null;
  }

  return choose(0, []);
}

function permutations(items) {
  if (items.length <= 1) return [items];
  return items.flatMap((item, index) => permutations(items.filter((_, otherIndex) => otherIndex !== index))
    .map((rest) => [item, ...rest]));
}

function getFiducials(cv, source, qr, questionCount) {
  const gray = new cv.Mat();
  const equalized = new cv.Mat();
  const blurred = new cv.Mat();
  try {
    cv.cvtColor(source, gray, cv.COLOR_RGBA2GRAY);
    cv.equalizeHist(gray, equalized);
    cv.GaussianBlur(equalized, blurred, new cv.Size(5, 5), 0);
    return findFiducialsCenterOut(cv, blurred, qr, questionCount);
  } finally {
    gray.delete();
    equalized.delete();
    blurred.delete();
  }
}

function normalizeCard(cv, source, questionCount, qr) {
  const fiducials = getFiducials(cv, source, qr, questionCount);
  const pageHeight = 230 + Math.ceil(questionCount / 2) * 34;
  const sourcePoints = cv.matFromArray(4, 1, cv.CV_32FC2, fiducials.source.flatMap(({ x, y }) => [x, y]));
  const targetPoints = cv.matFromArray(4, 1, cv.CV_32FC2, fiducials.target.flatMap(({ x, y }) => [x, y]));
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
  return readAnswersWithDetails(cv, normalized, questionCount, optionCount)
    .map(({ value, status }) => ({ value, status }));
}

function clusterCoordinates(values, minimumGap) {
  const groups = [];
  for (const value of [...values].sort((a, b) => a - b)) {
    const group = groups[groups.length - 1];
    if (!group || value - group[group.length - 1] > minimumGap) groups.push([value]);
    else group.push(value);
  }
  return groups.map((group) => group.reduce((sum, value) => sum + value, 0) / group.length);
}

function fitCoordinateBands(values, count) {
  if (values.length < count) return null;
  const sorted = [...values].sort((a, b) => a - b);
  let centers = Array.from({ length: count }, (_, index) =>
    sorted[Math.min(sorted.length - 1, Math.floor((index + 0.5) * sorted.length / count))]
  );
  for (let iteration = 0; iteration < 12; iteration += 1) {
    const sums = Array(count).fill(0);
    const sizes = Array(count).fill(0);
    for (const value of values) {
      let nearest = 0;
      for (let index = 1; index < count; index += 1) {
        if (Math.abs(value - centers[index]) < Math.abs(value - centers[nearest])) nearest = index;
      }
      sums[nearest] += value;
      sizes[nearest] += 1;
    }
    if (sizes.some((size) => !size)) return null;
    const next = sums.map((sum, index) => sum / sizes[index]).sort((a, b) => a - b);
    if (next.every((center, index) => Math.abs(center - centers[index]) < 0.5)) break;
    centers = next;
  }
  return centers;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return NaN;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function interpolateMissingCenters(centers) {
  const result = [...centers];
  for (let index = 0; index < result.length; index += 1) {
    if (result[index] !== null) continue;
    let left = index - 1;
    while (left >= 0 && result[left] === null) left -= 1;
    let right = index + 1;
    while (right < result.length && result[right] === null) right += 1;
    if (left >= 0 && right < result.length) {
      result[index] = result[left] + (result[right] - result[left]) * (index - left) / (right - left);
    } else if (left >= 0) {
      result[index] = result[left] + (index - left) * median(result.slice(0, index).slice(1).map((value, offset) => value - result[offset]).filter((value) => value > 0));
    } else if (right < result.length) {
      result[index] = result[right] - (right - index) * median(result.slice(right + 1).map((value, offset) => value - result[right + offset]).filter((value) => value > 0));
    }
  }
  return result.every(Number.isFinite) ? result : null;
}

function detectBubbleGrid(cv, gray, questionCount, optionCount) {
  // O layout atual de cartões maiores tem coordenadas fixas e não precisa de ajuste por Hough.
  if (questionCount >= 16) return null;
  const circles = new cv.Mat();
  try {
    const blurred = new cv.Mat();
    try {
      cv.GaussianBlur(gray, blurred, new cv.Size(5, 5), 1.2);
      cv.HoughCircles(blurred, circles, cv.HOUGH_GRADIENT, 1, 20, 100, 18, 7, 19);
    } finally {
      blurred.delete();
    }

    const points = [];
    const raw = circles.data32F || [];
    for (let index = 0; index + 2 < raw.length; index += 3) {
      const x = raw[index];
      const y = raw[index + 1];
      if (x < 35 || x > gray.cols - 35 || y < 155 || y > gray.rows - 18) continue;
      if (points.some((point) => Math.hypot(point.x - x, point.y - y) < 12)) continue;
      points.push({ x, y });
    }

    const expectedRows = Math.ceil(questionCount / 2);
    const sortedX = [...new Set(points.map((point) => Math.round(point.x)))].sort((a, b) => a - b);
    let splitAt = -1;
    let largestGap = 100;
    for (let index = 1; index < sortedX.length; index += 1) {
      const gap = sortedX[index] - sortedX[index - 1];
      if (gap > largestGap) { largestGap = gap; splitAt = index; }
    }
    if (splitAt < 0) return null;
    const splitX = (sortedX[splitAt - 1] + sortedX[splitAt]) / 2;
    const columns = [points.filter((point) => point.x < splitX), points.filter((point) => point.x > splitX)];
    const yCenters = columns.map((columnPoints) => fitCoordinateBands(columnPoints.map((point) => point.y), expectedRows));
    const centers = columns.map((columnPoints, columnIndex) => {
      const rowCenters = yCenters[columnIndex];
      if (!rowCenters) return null;
      const detectedRows = rowCenters.map((rowCenter) => columnPoints
        .filter((point) => Math.abs(point.y - rowCenter) < 18)
        .map((point) => point.x)
        .sort((a, b) => a - b));
      const rowsWithCenters = [];
      for (const values of detectedRows) {
        if (values.length >= optionCount) {
          rowsWithCenters.push(fitCoordinateBands(values, optionCount));
          continue;
        }
        const missing = optionCount - values.length;
        if (!missing || missing > 2 || !rowsWithCenters.length) return null;
        let best = null;
        const select = (valueIndex, optionIndex, selected) => {
          if (optionIndex === optionCount) {
            if (valueIndex !== values.length) return;
            const previous = rowsWithCenters[rowsWithCenters.length - 1];
            const beforePrevious = rowsWithCenters[rowsWithCenters.length - 2];
            const prediction = previous.map((center, index) => beforePrevious
              ? center + (center - beforePrevious[index])
              : center);
            const assigned = interpolateMissingCenters(selected.map((value) => value === undefined ? null : value));
            if (!assigned) return;
            const error = assigned.reduce((sum, center, index) => sum + Math.abs(center - prediction[index]), 0);
            if (!best || error < best.error) best = { error, centers: assigned };
            return;
          }
          const remainingValues = values.length - valueIndex;
          const remainingOptions = optionCount - optionIndex;
          if (remainingValues > 0) {
            select(valueIndex + 1, optionIndex + 1, [...selected, values[valueIndex]]);
          }
          if (remainingOptions > remainingValues) select(valueIndex, optionIndex + 1, [...selected, undefined]);
        };
        select(0, 0, []);
        if (!best) return null;
        rowsWithCenters.push(best.centers);
      }
      return rowsWithCenters;
    });
    if (centers.some((column) => !column || column.some((row) => !row))) return null;
    return { centers, yCenters };
  } finally {
    circles.delete();
  }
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

async function normalizeCardToBuffer(decoded, questionCount) {
  const cv = await getOpenCv();
  const source = cv.matFromArray(decoded.height, decoded.width, cv.CV_8UC4, new Uint8Array(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength));
  let normalized;
  try {
    normalized = normalizeCard(cv, source, questionCount, decoded);
  } finally {
    source.delete();
  }
  try {
    const pageHeight = 230 + Math.ceil(questionCount / 2) * 34;
    const rgba = new Uint8ClampedArray(normalized.data);
    return await sharp(rgba, { raw: { width: PAGE_WIDTH, height: pageHeight, channels: 4 } })
      .png()
      .toBuffer();
  } finally {
    normalized.delete();
  }
}

function readAnswersWithDetails(cv, normalized, questionCount, optionCount) {
  const gray = new cv.Mat();
  const detected = [];
  const rows = Math.ceil(questionCount / 2);
  try {
    cv.cvtColor(normalized, gray, cv.COLOR_RGBA2GRAY);
    const grid = detectBubbleGrid(cv, gray, questionCount, optionCount);
    for (let index = 0; index < questionCount; index += 1) {
      const column = index < rows ? 0 : 1;
      const row = index % rows;
      const columnStart = column === 0 ? 70 : 520;
      const scores = [];
      const optionCenters = [];
      for (let option = 0; option < optionCount; option += 1) {
        const centerX = grid
          ? grid.centers[column][row][option]
          : columnStart + 90 + option * 42;
        const centerY = grid ? grid.yCenters[column][row] : 190 + row * 34;
        optionCenters.push({ x: centerX, y: centerY });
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
      const marked = ranked.filter((entry) => entry.score >= 0.28);
      let result;
      if (marked.length > 1 && ranked[1].score >= ranked[0].score * 0.65) result = { value: null, status: "double" };
      else if (ranked[0].score < 0.28) result = { value: null, status: "blank" };
      else result = { value: LETTERS[ranked[0].option], status: "marked" };
      detected.push({ ...result, optionCenters, bestScore: ranked[0].score, allScores: scores });
    }
  } finally {
    gray.delete();
  }
  return detected;
}

async function readOmrAnswersWithDetails(decoded, questionCount, optionCount) {
  const cv = await getOpenCv();
  const source = cv.matFromArray(decoded.height, decoded.width, cv.CV_8UC4, new Uint8Array(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength));
  let normalized;
  try {
    normalized = normalizeCard(cv, source, questionCount, decoded);
  } finally {
    source.delete();
  }
  try {
    return readAnswersWithDetails(cv, normalized, questionCount, optionCount);
  } finally {
    normalized.delete();
  }
}

async function identifyAnswerKey(decoded, questionCount, optionCount, detected) {
  const cv = await getOpenCv();
  const source = cv.matFromArray(decoded.height, decoded.width, cv.CV_8UC4, new Uint8Array(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength));
  
  let normalized;
  try {
    normalized = normalizeCardToBuffer(decoded, questionCount);
  } catch {
    // fallback para leitura direta se normalize falhar
    const { data, info } = await sharp(decoded.data, { raw: { width: decoded.width, height: decoded.height, channels: 4 } }).toBuffer({ resolveWithObject: true });
    normalized = new cv.Mat(info.height, info.width, cv.CV_8UC4, new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  
  const key = [];
  const rows = Math.ceil(questionCount / 2);
  
  for (let q = 0; q < questionCount; q += 1) {
    const column = q < rows ? 0 : 1;
    const row = q % rows;
    const columnStart = column === 0 ? 70 : 520;
    
    const optionCenters = [];
    for (let opt = 0; opt < optionCount; opt += 1) {
      optionCenters.push({
        x: columnStart + 90 + opt * 42,
        y: 190 + row * 34
      });
    }
    
    const markedOptions = [];
    detected.forEach((d, i) => {
      if (i !== q) return;
      if (d.status === "marked" && d.optionCenters) {
        d.optionCenters.forEach((center, optIdx) => {
          const dist = Math.hypot(center.x - optionCenters[optIdx].x, center.y - optionCenters[optIdx].y);
          if (dist < 25) {
            markedOptions.push({ option: optIdx, score: d.bestScore || 0 });
          }
        });
      }
    });
    
    let optionScores = new Array(optionCount).fill(0);
    detected.forEach((d) => {
      if (d.status === "marked" && d.allScores) {
        d.allScores.forEach((score, optIdx) => {
          optionScores[optIdx] += score;
        });
      }
    });
    
    let bestDarkness = -1;
    let bestOption = -1;
    for (let opt = 0; opt < optionCount; opt += 1) {
      const cx = columnStart + 90 + opt * 42;
      const cy = 190 + row * 34;
      let darkTotal = 0;
      let totalSamples = 0;
      for (let offsetY = -8; offsetY <= 8; offsetY += 1) {
        for (let offsetX = -8; offsetX <= 8; offsetX += 1) {
          if (offsetX * offsetX + offsetY * offsetY > 64) continue;
          const sx = Math.round(cx + offsetX);
          const sy = Math.round(cy + offsetY);
          if (sx >= 0 && sx < decoded.width && sy >= 0 && sy < decoded.height) {
            const pixelData = source.get(sy, sx);
            if (pixelData && pixelData[3] > 0) {
              darkTotal += pixelData[0];
              totalSamples += 1;
            }
          }
        }
      }
      const avgDarkness = totalSamples > 0 ? darkTotal / totalSamples : 0;
      if (avgDarkness > bestDarkness) {
        bestDarkness = avgDarkness;
        bestOption = opt;
      }
    }
    
    let bestConsistency = -Infinity;
    if (markedOptions.length > 0) {
      markedOptions.sort((a, b) => b.score - a.score);
      const topCount = Math.max(1, Math.floor(markedOptions.length * 2 / 3));
      const topScores = markedOptions.slice(0, topCount).map(m => m.score);
      const avgScore = topScores.reduce((a, b) => a + b, 0) / topCount;
      if (avgScore > bestConsistency) {
        bestConsistency = avgScore;
        bestOption = markedOptions[0].option;
      }
    }
    
    if (bestOption !== -1) {
      key.push({
        question: q + 1,
        answer: optionCount > 5 ? String.fromCharCode(65 + bestOption) : LETTERS[bestOption],
        confidence: bestConsistency > 0 ? Math.min(1, bestConsistency * 5) : 0.5
      });
    } else if (bestOption !== -1) {
      key.push({
        question: q + 1,
        answer: LETTERS[bestOption],
        confidence: bestDarkness > 200 ? 0.8 : 0.3
      });
    } else {
      key.push({
        question: q + 1,
        answer: LETTERS[bestOption >= 0 ? bestOption : 0],
        confidence: 0.3
      });
    }
  }
  
  key.sort((a, b) => a.question - b.question);
  return key;
}

// Groq client será inicializado sob demanda na função identifyAnswerKeyWithGroq
const Groq = require("groq-sdk");

async function identifyAnswerKeyWithGroq(decoded, questionCount, optionCount, detected) {
  if (!groqClient) {
    console.warn("Groq client not available, falling back to heuristics");
    return identifyAnswerKey(decoded, questionCount, optionCount, detected);
  }

  try {
    // Normalizar a imagem para o layout padrão
    let normalizedBuffer;
    try {
      normalizedBuffer = await normalizeCardToBuffer(decoded, questionCount);
    } catch {
      // Se normalize falhar, usar a imagem original redimensionada
      const metadata = await sharp(decoded.data, { raw: { width: decoded.width, height: decoded.height, channels: 4 } }).metadata();
      normalizedBuffer = await sharp(decoded.data)
        .resize(1000, null, { withoutEnlargement: true, fit: "inside" })
        .toBuffer();
    }

    // Converter para base64 (formato JPEG para melhor qualidade/menor tamanho)
    const { data: base64Data } = await sharp(normalizedBuffer)
      .jpeg({ quality: 80 })
      .toBuffer({ resolveWithObject: true });

    // Prompt instruindo o modelo a identificar o gabarito OMR
    const prompt = `Analyze this OMR (Optical Mark Recognition) answer sheet image. 

    The image contains a standard "Folha Clara" answer sheet with:
    - A QR code at the top for exam identification
    - 20 questions (or ` + questionCount + ` questions), arranged in 2 columns
    - Each question has 5 options labeled A, B, C, D, E
    - The options are circular bubbles arranged in two columns (left column: questions 1-10, right column: questions 11-20)
    - For each question, exactly one option should be marked, or none (blank), or multiple (double)

    Please analyze the image and return a JSON array with the detected answers in this exact format:
    [
      {"question": 1, "answer": "A" | "B" | "C" | "D" | "E" | "BLANK" | "DOUBLE"},
      {"question": 2, "answer": "A" | "B" | "C" | "D" | "E" | "BLANK" | "DOUBLE"},
      ...
    ]

    Rules:
    - "BLANK" means no option was marked for that question
    - "DOUBLE" means more than one option was marked for that question  
    - For marked options, return the letter (A-E) that appears to be marked
    - Be careful to distinguish between truly blank questions vs questions with light marks
    - The image may have perspective distortion, noise, or compression artifacts

    Return ONLY the JSON array, no other text or explanation.`;
    
    const chatCompletion = await groqClient.chat.completions.create({
      messages: [
        {"role": "user", "content": prompt, "images": [base64Data] }
      ],
      model: "meta-llama/llama-3.2-11b-vision-instruct",
      temperature: 0.0,  // Deterministic results
      max_tokens: 500
    });

    const responseContent = chatCompletion.choices[0].message.content.trim();
    
    // Extrair JSON do response
    let keyArray;
    try {
      // O modelo pode envolver o JSON em blocos de código, então tentamos extrair
      const jsonMatch = responseContent.match(/\[.*\]/s);
      if (jsonMatch) {
        keyArray = JSON.parse(jsonMatch[0]);
      } else {
        keyArray = JSON.parse(responseContent);
      }
    } catch (e) {
      console.warn("Failed to parse Groq response as JSON:", e.message);
      return identifyAnswerKey(decoded, questionCount, optionCount, detected);
    }
    
    // Validar e formatar o resultado
    const key = [];
    const rows = Math.ceil(questionCount / 2);
    const LETTERS = ["A", "B", "C", "D", "E"];
    
    keyArray.forEach(item => {
      const q = item.question;
      if (q >= 1 && q <= questionCount) {
        // Normalizar o status
        let status = "UNKNOWN";
        if (typeof item.answer === "string") {
          const upper = item.answer.trim().toUpperCase();
          if (upper === "BLANK") status = "BLANK";
          else if (upper === "DOUBLE") status = "DOUBLE";
          else if (upper === "A" || upper === "B" || upper === "C" || upper === "D" || upper === "E") status = "MARKED";
        }
        key.push({
          question: q,
          answer: status,
          confidence: item.confidence !== undefined ? item.confidence : 0.8
        });
      }
    });
    
    // Ordenar por número da questão
    key.sort((a, b) => a.question - b.question);
    
    // Preencher questões não retornadas
    const answeredQuestions = new Set(key.map(k => k.question));
    for (let q = 1; q <= questionCount; q += 1) {
      if (!answeredQuestions.has(q)) {
        key.push({
          question: q,
          answer: "BLANK",
          confidence: 0.5
        });
      }
    }
    
    return key;
  } catch (error) {
    console.warn("Groq API error, falling back to heuristics:", error.message);
    return identifyAnswerKey(decoded, questionCount, optionCount, detected);
  }
}

module.exports = { decodeOmrImage, readOmrAnswers, readOmrAnswersWithDetails, normalizeCardToBuffer, readAnswersWithDetails, identifyAnswerKey, identifyAnswerKeyWithGroq };
