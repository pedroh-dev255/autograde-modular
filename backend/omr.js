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
    try {
      binary = makeAdaptiveBinary(cv, region);
      const candidates = findMarkerCandidates(cv, binary, qr.qrSide, left, top, qr.qrCenter)
        .sort((a, b) => Math.hypot(a.x - centerX, a.y - centerY) - Math.hypot(b.x - centerX, b.y - centerY));
      for (const candidate of candidates) {
        if (candidate.legacySquare && candidate.size / qr.qrSide >= 0.11 && candidate.size / qr.qrSide <= 0.3) {
          const duplicate = legacyCandidates.some((point) => Math.hypot(point.x - candidate.x, point.y - candidate.y) < candidate.size * 0.4);
          if (!duplicate) legacyCandidates.push(candidate);
        }
        if (candidate.size / qr.qrSide >= 0.25 && candidate.size / qr.qrSide <= 0.62) {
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
      region.delete();
    }
  }

  // Deduplicar candidatos (mesmo ponto pode aparecer em múltiplas expansões de raio)
  const uniqueCandidates = allCandidates.filter((p, index, self) =>
    index === self.findIndex((q) => Math.hypot(q.x - p.x, q.y - p.y) < 5)
  );
  // Prioridade 1: usar o QR como referência para encontrar marcadores (mais robusto para fotos reais)
  const byQr = findMarkersByQrReference(cv, uniqueCandidates, qr, markerTargets, gray.cols, gray.rows);
  if (byQr) return byQr;
  // Prioridade 2: encontrar 4 cantos por posição geográfica
  if (uniqueCandidates.length >= 4) {
    const cornersByPosition = findCornersByPosition(cv, uniqueCandidates, qr, markerTargets, gray.cols, gray.rows);
    if (cornersByPosition) return cornersByPosition;
  }
  // Prioridade 3: coded markers (mais preciso quando o decode funciona)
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
          const ordered = [...pts].sort((a, b) => {
            const angleA = Math.atan2(a.y - c4y, a.x - c4x);
            const angleB = Math.atan2(b.y - c4y, b.x - c4x);
            const normA = ((angleA + Math.PI / 2) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
            const normB = ((angleB + Math.PI / 2) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
            return normA - normB;
          });
          // Converter para horário (targets são TL, TR, BR, BL)
          const ptsCW = [ordered[0], ordered[3], ordered[2], ordered[1]];
          const srcArea = polygonArea(ptsCW);
          const areaRatio = srcArea / Math.max(tgtArea, 1);
          if (areaRatio < 0.25 || areaRatio > 4.0) continue;

          // Score: quão próximo da área alvo + quão centrado no centro da imagem
          const areaScore = Math.abs(Math.log(areaRatio));
          const centerDist = Math.hypot(c4x - cx, c4y - cy);
          const score = areaScore + centerDist * 0.001;

          if (score < bestScore) {
            bestScore = score;
            best = { source: ptsCW, target: orderedTargets };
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
  // Layout do template: QR center em (164, 99), qrSide nominal 128
  // Offsets dos marcadores em relação ao QR center (no espaço do template)
  const markerOffsets = [
    { x: 32 - 164, y: 32 - 99 },      // TL
    { x: 968 - 164, y: 32 - 99 },     // TR
    { x: 968 - 164, y: (pageHeight - 32) - 99 }, // BR
    { x: 32 - 164, y: (pageHeight - 32) - 99 },  // BL
  ];
  // Tentar múltiplos scales para lidar com gabaritos impressos em tamanhos diferentes
  const scales = [0.5, 0.7, 0.9, 1.0, 1.2, 1.5, qr.qrSide / 128];
  for (const scale of scales) {
    const searchRadius = 90 * scale;
    const selected = [];
    let ok = true;
    for (let i = 0; i < 4; i += 1) {
      const expectedX = qr.qrCenter.x + markerOffsets[i].x * scale;
      const expectedY = qr.qrCenter.y + markerOffsets[i].y * scale;
      let best = null;
      let bestDist = Infinity;
      for (const cand of candidates) {
        const dist = Math.hypot(cand.x - expectedX, cand.y - expectedY);
        if (dist < searchRadius && dist < bestDist) {
          bestDist = dist;
          best = cand;
        }
      }
      if (!best) { ok = false; break; }
      selected.push({ point: best, target: { x: markerTargets[i][0], y: markerTargets[i][1] } });
    }
    if (!ok) continue;
    const pts = selected.map((s) => s.point);
    const srcArea = polygonArea(pts);
    const tgtArea = polygonArea(markerTargets.map(([x, y]) => ({ x, y })));
    const areaRatio = srcArea / Math.max(tgtArea, 1);
    if (areaRatio < 0.25 || areaRatio > 4.0) continue;
    return {
      source: selected.map((s) => s.point),
      target: selected.map((s) => s.target),
    };
  }
  return null;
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
    for (let index = 0; index < questionCount; index += 1) {
      const column = index < rows ? 0 : 1;
      const row = index % rows;
      const columnStart = column === 0 ? 70 : 520;
      const scores = [];
      const optionCenters = [];
      for (let option = 0; option < optionCount; option += 1) {
        const centerX = columnStart + 90 + option * 42;
        const centerY = 190 + row * 34;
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
      const marked = ranked.filter((entry) => entry.score >= 0.2);
      let result;
      if (marked.length > 1) result = { value: null, status: "double" };
      else if (ranked[0].score < 0.2) result = { value: null, status: "blank" };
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

module.exports = { decodeOmrImage, readOmrAnswers, readOmrAnswersWithDetails, normalizeCardToBuffer, readAnswersWithDetails, identifyAnswerKey };