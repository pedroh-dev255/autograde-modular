const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const QRCode = require("qrcode");
const sharp = require("sharp");
const { decodeOmrImage, readOmrAnswers } = require("../omr");

const examId = "12345678-1234-1234-1234-123456789012";
const questionCount = 20;
const optionCount = 5;
const answers = new Map([[0, 1], [19, 4]]);

async function makeAnswerCard({ missingMarkerDots = 0 } = {}) {
  const width = 1000;
  const rows = Math.ceil(questionCount / 2);
  const height = 230 + rows * 34;
  const qr = await QRCode.toDataURL(`FC1|${examId}`, { width: 128, margin: 0 });
  const shapes = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}">`,
    `<rect width="${width}" height="${height}" fill="#fff"/>`,
  ];
  const markerDotCounts = [1, 6, 11, 16];
  [[32, 32], [968, 32], [968, height - 32], [32, height - 32]].forEach(([x, y], markerIndex) => {
    shapes.push(`<circle cx="${x}" cy="${y}" r="28" fill="#000"/>`);
    const dotCount = markerDotCounts[markerIndex] - (markerIndex === 3 ? missingMarkerDots : 0);
    for (let dot = 0; dot < dotCount; dot += 1) {
      const angle = -Math.PI / 2 + dot * Math.PI * 2 / 18;
      shapes.push(`<circle cx="${x + Math.cos(angle) * 18}" cy="${y + Math.sin(angle) * 18}" r="2" fill="#fff"/>`);
    }
  });
  shapes.push(`<image x="100" y="35" width="128" height="128" href="${qr}"/>`);
  for (const [columnStart, column] of [[70, 0], [520, 1]]) {
    for (let option = 0; option < optionCount; option += 1) {
      shapes.push(`<text x="${columnStart + 90 + option * 42}" y="176" text-anchor="middle">${String.fromCharCode(65 + option)}</text>`);
    }
    for (let row = 0; row < rows; row += 1) {
      const question = column * rows + row;
      if (question >= questionCount) break;
      const centerY = 190 + row * 34;
      for (let option = 0; option < optionCount; option += 1) {
        const marked = answers.get(question) === option;
        shapes.push(`<circle cx="${columnStart + 90 + option * 42}" cy="${centerY}" r="10.5" fill="${marked ? "#000" : "#fff"}" stroke="#000" stroke-width="1.7"/>`);
      }
    }
  }
  shapes.push("</svg>");
  return sharp(Buffer.from(shapes.join(""))).png().toBuffer();
}

async function getOpenCv() {
  let cv = require("@techstark/opencv-js");
  if (cv instanceof Promise) cv = await cv;
  else if (!cv.Mat) await new Promise((resolve) => { cv.onRuntimeInitialized = resolve; });
  return cv;
}

async function makePerspectivePhoto(image) {
  const { data, info } = await sharp(image).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const cv = await getOpenCv();
  const source = cv.matFromArray(info.height, info.width, cv.CV_8UC4, new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  const sourcePoints = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, info.width, 0, info.width, info.height, 0, info.height]);
  const targetPoints = cv.matFromArray(4, 1, cv.CV_32FC2, [155, 75, 1085, 145, 1140, 805, 80, 735]);
  const transform = cv.getPerspectiveTransform(sourcePoints, targetPoints);
  const warped = new cv.Mat();
  try {
    cv.warpPerspective(source, warped, transform, new cv.Size(1200, 850), cv.INTER_LINEAR, cv.BORDER_CONSTANT, new cv.Scalar(255, 255, 255, 255));
    return sharp(Buffer.from(warped.data), { raw: { width: warped.cols, height: warped.rows, channels: 4 } }).png().toBuffer();
  } finally {
    source.delete();
    sourcePoints.delete();
    targetPoints.delete();
    transform.delete();
    warped.delete();
  }
}

async function assertKnownAnswers(image) {
  const decoded = await decodeOmrImage(image);
  assert.equal(decoded.examId, examId);
  const detected = await readOmrAnswers(decoded, questionCount, optionCount);
  assert.equal(detected.length, questionCount);
  assert.equal(detected[0].value, "B");
  assert.equal(detected[0].status, "marked");
  assert.equal(detected[19].value, "E");
  assert.equal(detected[19].status, "marked");
  assert.ok(detected.slice(1, 19).every((answer) => answer.status === "blank"), JSON.stringify(detected));
}

test("decodes QR, rectifies card and reads filled alternatives on the backend", async () => {
  await assertKnownAnswers(await makeAnswerCard());
});

test("reads a card photographed upside down", async () => {
  const image = await makeAnswerCard();
  const rotated = await sharp(image).rotate(180, { background: "white" }).png().toBuffer();
  await assertKnownAnswers(rotated);
});

test("reads a card rotated by a quarter turn", async () => {
  const image = await makeAnswerCard();
  const rotated = await sharp(image).rotate(90, { background: "white" }).png().toBuffer();
  await assertKnownAnswers(rotated);
});

test("reads a card photographed with perspective distortion", async () => {
  const image = await makeAnswerCard();
  await assertKnownAnswers(await makePerspectivePhoto(image));
});

test("reads a compressed card under a soft shadow and slight blur", async () => {
  const image = await makeAnswerCard();
  const { width, height } = await sharp(image).metadata();
  const shadow = Buffer.from(`<svg width="${width}" height="${height}"><defs><linearGradient id="shade" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#555" stop-opacity=".18"/><stop offset=".42" stop-color="#555" stop-opacity=".04"/><stop offset="1" stop-color="#555" stop-opacity=".12"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#shade)"/></svg>`);
  const imperfect = await sharp(image).composite([{ input: shadow }]).blur(0.3).jpeg({ quality: 76 }).toBuffer();
  await assertKnownAnswers(imperfect);
});

test("recognizes a corner marker with one missing printed dot", async () => {
  await assertKnownAnswers(await makeAnswerCard({ missingMarkerDots: 1 }));
});

test("recognizes a corner marker with two missing printed dots", async () => {
  await assertKnownAnswers(await makeAnswerCard({ missingMarkerDots: 2 }));
});

test("reads the three real photographed cards in the correct orientation", async () => {
  const photoDirectory = path.join(__dirname, "test-photos");
  const expectedByPhoto = new Map([
    ["WhatsApp Image 2026-12-03 at 18.01.24.jpeg", ["A", "E", "C", "E", "E", "A", "B", "C"]],
    ["WhatsApp Image 2026-12-03 at 18.01.24 (1).jpeg", ["A", "E", "C", "E", "E", "A", "B", "C"]],
    ["WhatsApp Image 2026-12-03 at 18.17.01.jpeg", Array(8).fill(null)],
  ]);

  for (const [fileName, expected] of expectedByPhoto) {
    const decoded = await decodeOmrImage(fs.readFileSync(path.join(photoDirectory, fileName)));
    const detected = await readOmrAnswers(decoded, 8, 5);
    assert.deepEqual(detected.map((answer) => answer.value), expected, fileName);
    assert.deepEqual(detected.map((answer) => answer.status), expected.map((answer) => answer ? "marked" : "blank"), fileName);
  }
});

test("rejects an image without a valid Folha Clara QR", async () => {
  const invalidImage = await sharp({
    create: { width: 64, height: 64, channels: 3, background: "white" },
  }).png().toBuffer();
  await assert.rejects(() => decodeOmrImage(invalidImage), /Não encontrei o QR/);
});
