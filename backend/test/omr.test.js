const assert = require("node:assert/strict");
const test = require("node:test");
const QRCode = require("qrcode");
const sharp = require("sharp");
const { decodeOmrImage, readOmrAnswers } = require("../omr");

const examId = "12345678-1234-1234-1234-123456789012";
const questionCount = 20;
const optionCount = 5;
const answers = new Map([[0, 1], [19, 4]]);

async function makeAnswerCard() {
  const width = 1000;
  const rows = Math.ceil(questionCount / 2);
  const height = 230 + rows * 34;
  const qr = await QRCode.toDataURL(`FC1|${examId}`, { width: 140, margin: 0 });
  const shapes = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}">`,
    `<rect width="${width}" height="${height}" fill="#fff"/>`,
  ];
  [[22, 22], [954, 22], [954, height - 46], [22, height - 46]].forEach(([x, y]) => {
    shapes.push(`<rect x="${x}" y="${y}" width="24" height="24" fill="#000"/>`);
  });
  shapes.push(`<image x="436" y="35" width="128" height="128" href="${qr}"/>`);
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

test("decodes QR, rectifies card and reads filled alternatives on the backend", async () => {
  const image = await makeAnswerCard();
  const decoded = await decodeOmrImage(image);
  assert.equal(decoded.examId, examId);

  const detected = await readOmrAnswers(decoded, questionCount, optionCount);
  assert.equal(detected.length, questionCount);
  assert.equal(detected[0].value, "B");
  assert.equal(detected[0].status, "marked");
  assert.equal(detected[19].value, "E");
  assert.equal(detected[19].status, "marked");
  assert.ok(detected.slice(1, 19).every((answer) => answer.status === "blank"), JSON.stringify(detected));
});

test("rejects an image without a valid Folha Clara QR", async () => {
  const invalidImage = await sharp({
    create: { width: 64, height: 64, channels: 3, background: "white" },
  }).png().toBuffer();
  await assert.rejects(() => decodeOmrImage(invalidImage), /Não encontrei o QR/);
});
