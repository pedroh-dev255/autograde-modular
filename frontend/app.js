const LETTERS = ["A", "B", "C", "D", "E"];
const PAGE = { width: 1000 };
//const API_BASE_URL = `${window.location.protocol}//${window.location.hostname}:3000/api`;
const API_BASE_URL = 'https://code.phcore.com.br/proxy/3000/api';

const state = {
  questionCount: 20,
  optionCount: 5,
  title: "Avaliação de conhecimentos",
  answers: Array(20).fill(null),
  points: Array(20).fill(1),
  examId: null,
  currentUser: null,
  savedExams: [],
  authMode: "login",
  results: [],
  cameraStream: null,
  scanInProgress: false,
};

const elements = {
  answerKey: document.querySelector("#answerKey"),
  questionCount: document.querySelector("#questionCount"),
  optionCount: document.querySelector("#optionCount"),
  examTitle: document.querySelector("#examTitle"),
  sheetPreview: document.querySelector("#sheetPreview"),
  cameraVideo: document.querySelector("#cameraVideo"),
  cameraPlaceholder: document.querySelector("#cameraPlaceholder"),
  cameraState: document.querySelector("#cameraState"),
  cameraButton: document.querySelector("#cameraButton"),
  captureButton: document.querySelector("#captureButton"),
  imageUpload: document.querySelector("#imageUpload"),
  scanMessage: document.querySelector("#scanMessage"),
  toast: document.querySelector("#toast"),
};

let toastTimer;

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);
}

async function apiRequest(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.body && !(options.body instanceof FormData) && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return fetch(`${API_BASE_URL}${path}`, { ...options, headers, credentials: "include" });
}

function getBubbleCenters(questionCount = state.questionCount, optionCount = state.optionCount) {
  const rows = Math.ceil(questionCount / 2);
  return Array.from({ length: questionCount }, (_, index) => {
    const column = index < rows ? 0 : 1;
    const row = index % rows;
    const columnStart = column === 0 ? 70 : 520;
    return Array.from({ length: optionCount }, (_, option) => ({
      x: columnStart + 90 + option * 42,
      y: 190 + row * 34,
    }));
  });
}

function getPageHeight(questionCount = state.questionCount) {
  return 230 + Math.ceil(questionCount / 2) * 34;
}

function getQrPayload() {
  return state.examId ? `FC1|${state.examId}` : "";
}

function makeQrSvg(payload, x, y, size) {
  if (!window.qrcode) return "";
  const qr = window.qrcode(0, "M");
  qr.addData(payload);
  qr.make();
  const modules = qr.getModuleCount();
  const quietZone = 4;
  const viewSize = modules + quietZone * 2;
  const cells = [];
  for (let row = 0; row < modules; row += 1) {
    for (let column = 0; column < modules; column += 1) {
      if (qr.isDark(row, column)) {
        cells.push(`<rect x="${column + quietZone}" y="${row + quietZone}" width="1" height="1"/>`);
      }
    }
  }
  return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 ${viewSize} ${viewSize}" shape-rendering="crispEdges"><rect width="${viewSize}" height="${viewSize}" fill="#fff"/><g fill="#17241f">${cells.join("")}</g></svg>`;
}

function makeFiducialSvg(x, y, code) {
  const holeCount = [1, 6, 11, 16][code - 1];
  const holes = Array.from({ length: holeCount }, (_, index) => {
    const angle = -Math.PI / 2 + index * Math.PI * 2 / 18;
    const offsetX = Math.cos(angle) * 18;
    const offsetY = Math.sin(angle) * 18;
    return `<circle cx="${x + offsetX}" cy="${y + offsetY}" r="2" fill="#fff"/>`;
  }).join("");
  return `<circle cx="${x}" cy="${y}" r="28" fill="#000"/>${holes}`;
}

function makeSheetSvg() {
  const centers = getBubbleCenters();
  const rows = Math.ceil(state.questionCount / 2);
  const pageHeight = getPageHeight();
  const columns = [70, 520];
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${PAGE.width} ${pageHeight}" role="img" aria-label="Cartão de respostas OMR">`,
    `<rect width="${PAGE.width}" height="${pageHeight}" fill="#fff"/>`,
  ];
  const qrSvg = state.examId ? makeQrSvg(getQrPayload(), 100, 35, 128) : "";
  [[32, 32], [968, 32], [968, pageHeight - 32], [32, pageHeight - 32]].forEach(([x, y], index) => {
    parts.push(makeFiducialSvg(x, y, index + 1));
  });
  if (qrSvg) parts.push(qrSvg);
  columns.forEach((columnStart, column) => {
    LETTERS.slice(0, state.optionCount).forEach((letter, option) => {
      parts.push(`<text x="${columnStart + 90 + option * 42}" y="176" text-anchor="middle" fill="#000" font-family="Arial,sans-serif" font-size="13" font-weight="700">${letter}</text>`);
    });
    for (let row = 0; row < rows; row += 1) {
      const questionIndex = column * rows + row;
      if (questionIndex >= state.questionCount) break;
      const center = centers[questionIndex][0];
      parts.push(`<text x="${columnStart + 58}" y="${center.y + 5}" text-anchor="middle" fill="#000" font-family="Arial,sans-serif" font-size="13" font-weight="700">${questionIndex + 1}</text>`);
      centers[questionIndex].forEach((bubble) => {
        parts.push(`<circle cx="${bubble.x}" cy="${bubble.y}" r="10.5" fill="#fff" stroke="#000" stroke-width="1.7"/>`);
      });
    }
  });
  parts.push("</svg>");
  return parts.join("");
}

function renderSheet() {
  elements.sheetPreview.innerHTML = makeSheetSvg();
  elements.sheetPreview.style.aspectRatio = `${PAGE.width} / ${getPageHeight()}`;
  document.querySelector("#previewQuestionCount").textContent = state.questionCount;
  document.querySelector("#activeExamTitle").textContent = state.title.trim() || "Avaliação sem título";
  document.querySelector("#activeExamQuestions").textContent = state.questionCount;
  document.querySelector("#activeExamOptions").textContent = state.optionCount;
  document.querySelector("#downloadButton").disabled = !state.examId || !window.qrcode;
}

function renderKey() {
  const options = LETTERS.slice(0, state.optionCount);
  elements.answerKey.innerHTML = state.answers.map((answer, question) => `
    <div class="key-row">
      <div class="key-row-main">
        <span class="question-label">${String(question + 1).padStart(2, "0")}</span>
        <div class="answer-options" role="group" aria-label="Resposta da questão ${question + 1}">
          ${options.map((letter) => `<button type="button" class="answer-choice${answer === letter ? " selected" : ""}" data-question="${question}" data-answer="${letter}" aria-pressed="${answer === letter}" aria-label="Questão ${question + 1}, alternativa ${letter}">${letter}</button>`).join("")}
        </div>
      </div>
      <label class="key-points" for="points-${question}"><input id="points-${question}" type="number" min="0.01" max="1000" step="0.01" inputmode="decimal" value="${state.points[question]}" data-points="${question}" aria-label="Valor em pontos da questão ${question + 1}"/><span>pontos</span></label>
    </div>`).join("");
  document.querySelector("#keyProgress").textContent = `${state.answers.filter(Boolean).length} / ${state.questionCount}`;
}

function updateConfig(rawCount = elements.questionCount.value) {
  const count = Math.max(5, Math.min(60, Number.parseInt(rawCount, 10) || 20));
  state.questionCount = count;
  state.optionCount = Number(elements.optionCount.value);
  state.title = elements.examTitle.value;
  state.answers = Array.from({ length: count }, (_, index) => {
    const answer = state.answers[index];
    return answer && LETTERS.slice(0, state.optionCount).includes(answer) ? answer : null;
  });
  state.points = Array.from({ length: count }, (_, index) => state.points[index] ?? 1);
  state.examId = null;
  document.querySelector("#saveExamButton").disabled = false;
  document.querySelector("#saveExamButton").textContent = "Salvar prova e gabarito";
  elements.questionCount.value = count;
  renderKey();
  renderSheet();
  updateSaveStatus("A prova foi alterada e precisa ser salva novamente.");
}

function updateSaveStatus(message, type = "") {
  const status = document.querySelector("#saveStatus");
  status.textContent = message;
  status.classList.toggle("saved", type === "saved");
  status.classList.toggle("error", type === "error");
}

function invalidateSavedExam(message = "A prova foi alterada e precisa ser salva novamente.") {
  state.examId = null;
  document.querySelector("#saveExamButton").disabled = false;
  document.querySelector("#saveExamButton").textContent = "Salvar prova e gabarito";
  updateSaveStatus(message);
  renderSheet();
}

async function saveExam() {
  const saveButton = document.querySelector("#saveExamButton");
  if (!state.title.trim()) {
    updateSaveStatus("Informe o nome da prova.", "error");
    return;
  }
  if (state.answers.some((answer) => !answer)) {
    updateSaveStatus("Selecione a alternativa correta de todas as questões.", "error");
    return;
  }
  if (state.points.some((points) => !Number.isFinite(Number(points)) || Number(points) <= 0)) {
    updateSaveStatus("Cada questão precisa ter um valor maior que zero.", "error");
    return;
  }
  saveButton.disabled = true;
  saveButton.textContent = "Salvando prova…";
  updateSaveStatus("Conectando ao backend…");
  try {
    const response = await apiRequest("/exams", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: state.title.trim(),
        questionCount: state.questionCount,
        optionCount: state.optionCount,
        questions: state.answers.map((answer, index) => ({ answer, points: Number(state.points[index]) })),
      }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Não foi possível salvar a prova.");
    state.examId = data.id;
    saveButton.disabled = true;
    saveButton.textContent = "Prova salva";
    updateSaveStatus(`Prova salva. ID ${state.examId}`, "saved");
    renderSheet();
    await loadLibrary();
    showToast("Prova e gabarito salvos no banco de dados.");
  } catch (error) {
    updateSaveStatus(error.message || "Backend indisponível. Confira o servidor e o banco de dados.", "error");
  } finally {
    saveButton.disabled = Boolean(state.examId);
    saveButton.textContent = state.examId ? "Prova salva" : "Salvar prova e gabarito";
  }
}

function setAuthMode(mode) {
  state.authMode = mode;
  const registering = mode === "register";
  document.querySelectorAll("[data-auth-mode]").forEach((button) => {
    const active = button.dataset.authMode === mode;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  });
  document.querySelector("#authNameGroup").hidden = !registering;
  document.querySelector("#authName").required = registering;
  document.querySelector("#authPassword").autocomplete = registering ? "new-password" : "current-password";
  document.querySelector("#authFormTitle").textContent = registering ? "Crie sua conta" : "Bem-vindo de volta";
  document.querySelector("#authFormSubtitle").textContent = registering
    ? "Sua biblioteca pessoal começa aqui."
    : "Acesse sua biblioteca de provas.";
  document.querySelector("#authSubmit").textContent = registering ? "Criar conta" : "Entrar";
  document.querySelector("#authError").hidden = true;
}

function showAuthError(message) {
  const error = document.querySelector("#authError");
  error.textContent = message;
  error.hidden = false;
}

function activateAccount(user) {
  state.currentUser = user;
  document.querySelector("#authGate").hidden = true;
  document.querySelector("#appShell").hidden = false;
  document.querySelector("#accountName").textContent = user.name;
  loadLibrary();
}

function showLogin(message = "") {
  state.cameraStream?.getTracks().forEach((track) => track.stop());
  state.cameraStream = null;
  state.currentUser = null;
  state.savedExams = [];
  state.results = [];
  state.examId = null;
  state.title = "Avaliação de conhecimentos";
  state.questionCount = 20;
  state.optionCount = 5;
  state.answers = Array(20).fill(null);
  state.points = Array(20).fill(1);
  document.querySelector("#authGate").hidden = false;
  document.querySelector("#appShell").hidden = true;
  document.querySelector("#examTitle").value = state.title;
  elements.questionCount.value = state.questionCount;
  elements.optionCount.value = String(state.optionCount);
  document.querySelector("#scanCount").textContent = "0";
  elements.cameraVideo.srcObject = null;
  elements.cameraVideo.hidden = true;
  elements.cameraPlaceholder.hidden = false;
  elements.cameraButton.textContent = "Ativar câmera";
  elements.cameraState.textContent = "Câmera desligada";
  elements.captureButton.disabled = true;
  document.querySelector("#sheetIdentity").value = "";
  document.querySelector("#detailPanel").hidden = true;
  document.querySelector("#gradeDialog").close();
  renderKey();
  renderSheet();
  renderResults();
  setAuthMode("login");
  if (message) showAuthError(message);
}

async function initializeAccount() {
  try {
    const response = await apiRequest("/auth/me");
    if (!response.ok) {
      showLogin(response.status === 401 ? "" : "Não foi possível validar a conta. Verifique a conexão com a API.");
      return;
    }
    const data = await response.json();
    activateAccount(data.user);
  } catch {
    showLogin("Não foi possível conectar à plataforma. Verifique se o servidor está ativo.");
  }
}

async function submitAuthentication(event) {
  event.preventDefault();
  const submitButton = document.querySelector("#authSubmit");
  const error = document.querySelector("#authError");
  const route = state.authMode === "register" ? "/auth/register" : "/auth/login";
  const payload = {
    name: document.querySelector("#authName").value.trim(),
    email: document.querySelector("#authEmail").value.trim(),
    password: document.querySelector("#authPassword").value,
  };
  error.hidden = true;
  submitButton.disabled = true;
  submitButton.textContent = state.authMode === "register" ? "Criando conta…" : "Entrando…";
  try {
    const response = await apiRequest(route, { method: "POST", body: JSON.stringify(payload) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Não foi possível autenticar.");
    document.querySelector("#authForm").reset();
    activateAccount(data.user);
  } catch (requestError) {
    showAuthError(requestError.message || "Falha de conexão. Tente novamente.");
  } finally {
    submitButton.disabled = false;
    submitButton.textContent = state.authMode === "register" ? "Criar conta" : "Entrar";
  }
}

function renderLibrary() {
  const empty = document.querySelector("#emptyLibrary");
  const table = document.querySelector("#libraryTable");
  const count = state.savedExams.length;
  empty.hidden = count > 0;
  table.hidden = count === 0;
  document.querySelector("#libraryCount").textContent = count;
  document.querySelector("#librarySummary").textContent = `${count} ${count === 1 ? "prova salva" : "provas salvas"}`;
  document.querySelector("#libraryBody").innerHTML = state.savedExams.map((exam) => `
    <tr>
      <td>${escapeHtml(exam.title)}</td>
      <td>${exam.questionCount}</td>
      <td>${exam.optionCount}</td>
      <td>${formatPoints(exam.maxPoints)}</td>
      <td>${new Date(exam.createdAt).toLocaleDateString("pt-BR")}</td>
      <td><button class="row-link library-action" type="button" data-open-exam="${exam.id}">Abrir cartão</button><button class="row-link library-action" type="button" data-delete-exam="${exam.id}">Excluir</button></td>
    </tr>`).join("");
}

async function loadLibrary() {
  try {
    const response = await apiRequest("/exams");
    if (response.status === 401) {
      showLogin("Sua sessão expirou. Entre novamente.");
      return;
    }
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Não foi possível carregar as provas.");
    state.savedExams = data.exams;
    renderLibrary();
  } catch (error) {
    showToast(error.message || "Falha ao carregar sua biblioteca.");
  }
}

async function openSavedExam(examId) {
  try {
    const response = await apiRequest(`/exams/${examId}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Não foi possível abrir esta prova.");
    state.examId = data.id;
    state.title = data.title;
    state.questionCount = Number(data.questionCount);
    state.optionCount = Number(data.optionCount);
    state.answers = data.questions.map((question) => question.answer);
    state.points = data.questions.map((question) => Number(question.points));
    document.querySelector("#saveExamButton").disabled = true;
    document.querySelector("#saveExamButton").textContent = "Prova salva";
    elements.examTitle.value = state.title;
    elements.questionCount.value = state.questionCount;
    elements.optionCount.value = String(state.optionCount);
    renderKey();
    renderSheet();
    updateSaveStatus("Prova carregada da sua biblioteca.", "saved");
    showView("setup");
  } catch (error) {
    showToast(error.message || "Falha ao abrir a prova.");
  }
}

async function deleteSavedExam(examId) {
  const exam = state.savedExams.find((item) => item.id === examId);
  if (!exam || !window.confirm(`Excluir a prova “${exam.title}” e o gabarito salvo?`)) return;
  try {
    const response = await apiRequest(`/exams/${examId}`, { method: "DELETE" });
    if (!response.ok) {
      const data = await response.json();
      throw new Error(data.error || "Não foi possível excluir a prova.");
    }
    if (state.examId === examId) invalidateSavedExam("A prova foi excluída. Salve novamente para gerar um novo cartão.");
    await loadLibrary();
  } catch (error) {
    showToast(error.message || "Falha ao excluir a prova.");
  }
}

async function logout() {
  try {
    await apiRequest("/auth/logout", { method: "POST" });
  } catch {} finally {
    state.cameraStream?.getTracks().forEach((track) => track.stop());
    state.cameraStream = null;
    showLogin();
  }
}

function showToast(message) {
  elements.toast.textContent = message;
  elements.toast.classList.add("visible");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => elements.toast.classList.remove("visible"), 2800);
}

function showScanMessage(message, type = "success") {
  elements.scanMessage.textContent = message;
  elements.scanMessage.classList.toggle("error", type === "error");
  elements.scanMessage.hidden = false;
}

function setOmrStatus(message, ready = false) {
  const status = document.querySelector("#omrStatus");
  status.lastChild.textContent = message;
  status.classList.toggle("ready", ready);
}

function showView(name) {
  const views = { setup: "setupView", library: "libraryView", scan: "scanView", results: "resultsView" };
  Object.entries(views).forEach(([key, id]) => {
    const view = document.getElementById(id);
    const active = key === name;
    view.hidden = !active;
    view.classList.toggle("active", active);
  });
  document.querySelectorAll(".workflow-tab").forEach((tab) => {
    const active = tab.dataset.view === name;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-current", active ? "step" : "false");
  });
  if (name === "scan") setOmrStatus("A leitura será processada no servidor");
  if (name === "library") loadLibrary();
  if (name === "results") renderResults();
}

async function startCamera() {
  if (state.cameraStream) {
    state.cameraStream.getTracks().forEach((track) => track.stop());
    state.cameraStream = null;
    elements.cameraVideo.srcObject = null;
    elements.cameraVideo.hidden = true;
    elements.cameraPlaceholder.hidden = false;
    elements.cameraState.textContent = "Câmera desligada";
    elements.cameraButton.textContent = "Ativar câmera";
    elements.captureButton.disabled = true;
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    showScanMessage("Este navegador não disponibiliza câmera. Use Enviar imagem ou abra o aplicativo em localhost/HTTPS.", "error");
    return;
  }
  try {
    state.cameraStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } },
    });
    elements.cameraVideo.srcObject = state.cameraStream;
    elements.cameraVideo.hidden = false;
    elements.cameraPlaceholder.hidden = true;
    elements.cameraState.textContent = "Câmera ativa";
    elements.cameraButton.textContent = "Desativar câmera";
    elements.captureButton.disabled = false;
    elements.scanMessage.hidden = true;
  } catch (error) {
    const message = error.name === "NotAllowedError"
      ? "A permissão da câmera foi negada. Libere o acesso no navegador ou envie uma imagem."
      : "Não foi possível iniciar a câmera. Verifique se ela está disponível ou envie uma imagem.";
    showScanMessage(message, "error");
  }
}

async function downloadImage() {
  if (!state.examId) {
    showToast("Salve a prova para gerar o cartão com QR.");
    return;
  }
  if (!window.qrcode) {
    showToast("Não foi possível carregar o gerador de QR. Verifique a conexão e recarregue a página.");
    return;
  }
  const button = document.querySelector("#downloadButton");
  button.disabled = true;
  try {
    const svgBlob = new Blob([makeSheetSvg()], { type: "image/svg+xml;charset=utf-8" });
    const svgUrl = URL.createObjectURL(svgBlob);
    const image = new Image();
    image.src = svgUrl;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = PAGE.width * 2;
    canvas.height = getPageHeight() * 2;
    const context = canvas.getContext("2d");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    URL.revokeObjectURL(svgUrl);
    const pngBlob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!pngBlob) throw new Error("Não foi possível gerar o arquivo PNG.");
    const pngUrl = URL.createObjectURL(pngBlob);
    const link = document.createElement("a");
    link.href = pngUrl;
    link.download = `folha-clara-${state.examId}.png`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(pngUrl), 1000);
    showToast("Imagem PNG gerada com o QR de identificação.");
  } catch (error) {
    showToast(error.message || "Falha ao gerar a imagem PNG.");
  } finally {
    button.disabled = !state.examId || !window.qrcode;
  }
}

async function captureCamera() {
  if (!state.cameraStream || !elements.cameraVideo.videoWidth) return;
  const captureCanvas = document.createElement("canvas");
  captureCanvas.width = elements.cameraVideo.videoWidth;
  captureCanvas.height = elements.cameraVideo.videoHeight;
  captureCanvas.getContext("2d").drawImage(elements.cameraVideo, 0, 0);
  const blob = await new Promise((resolve) => captureCanvas.toBlob(resolve, "image/jpeg", 0.92));
  if (!blob) {
    showScanMessage("Não foi possível capturar a imagem da câmera. Tente novamente.", "error");
    return;
  }
  await processCurrentImage(new File([blob], "captura-camera.jpg", { type: "image/jpeg" }));
}

function readUploadedImage(file) {
  if (!file) return;
  processCurrentImage(file).finally(() => { elements.imageUpload.value = ""; });
}

async function processCurrentImage(file) {
  if (!file) return;
  if (state.scanInProgress) return;
  state.scanInProgress = true;
  elements.captureButton.disabled = true;
  elements.imageUpload.disabled = true;
  showScanMessage("Enviando a imagem e corrigindo no servidor…");
  try {
    const formData = new FormData();
    formData.append("image", file, file.name || "resposta.jpg");
    formData.append("studentName", document.querySelector("#sheetIdentity").value.trim());
    const response = await apiRequest("/scan", { method: "POST", body: formData });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "O servidor não conseguiu corrigir a imagem.");
    const result = {
      id: Date.now() + Math.random(),
      label: document.querySelector("#sheetIdentity").value.trim() || `Folha ${state.results.length + 1}`,
      title: data.exam.title,
      examId: data.exam.id,
      score: Number(data.score),
      maxScore: Number(data.maxScore),
      correctCount: Number(data.correctCount),
      blanks: Number(data.blanks),
      doubles: Number(data.doubles),
      total: Number(data.exam.questionCount),
      optionCount: Number(data.exam.optionCount),
      answers: data.answers,
      questions: data.questions,
      createdAt: new Date(),
    };
    state.results.unshift(result);
    document.querySelector("#sheetIdentity").value = "";
    document.querySelector("#scanCount").textContent = state.results.length;
    document.querySelector("#scanCounter").textContent = `${state.results.length} ${state.results.length === 1 ? "folha lida" : "folhas lidas"}`;
    showScanMessage(`${result.label}: nota ${formatPoints(result.score)} de ${formatPoints(result.maxScore)} pontos, com ${result.correctCount} de ${result.total} respostas corretas.`);
    renderResults();
    showGradeDialog(result);
  } catch (error) {
    showScanMessage(error.message || "A leitura falhou. Tente uma captura mais nítida, com a folha inteira visível.", "error");
  } finally {
    state.scanInProgress = false;
    elements.imageUpload.disabled = false;
    elements.captureButton.disabled = !state.cameraStream;
  }
}

function formatPoints(value) {
  return new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 2 }).format(value);
}

function showGradeDialog(result) {
  state.activeGradeId = result.id;
  document.querySelector("#gradeStudent").textContent = result.label;
  updateGradeSummary(result);
  renderGradeReview(result);
  document.querySelector("#gradeDialog").showModal();
}

function recalculateResult(result) {
  result.correctCount = result.answers.reduce((total, answer, index) => (
    total + (answer.status === "marked" && answer.value === result.questions[index].answer ? 1 : 0)
  ), 0);
  result.score = result.answers.reduce((total, answer, index) => (
    total + (answer.status === "marked" && answer.value === result.questions[index].answer
      ? Number(result.questions[index].points)
      : 0)
  ), 0);
  result.maxScore = result.questions.reduce((total, question) => total + Number(question.points), 0);
  result.blanks = result.answers.filter((answer) => answer.status === "blank").length;
  result.doubles = result.answers.filter((answer) => answer.status === "double").length;
}

function correctDetectedAnswer(result, questionIndex, selectedValue) {
  const answer = result.answers[questionIndex];
  if (!answer || !result.questions[questionIndex]) return false;
  answer.manuallyCorrected = true;
  if (selectedValue === "__double") {
    answer.value = null;
    answer.status = "double";
  } else if (selectedValue === "__blank") {
    answer.value = null;
    answer.status = "blank";
  } else if (LETTERS.slice(0, result.optionCount).includes(selectedValue)) {
    answer.value = selectedValue;
    answer.status = "marked";
  } else {
    return false;
  }
  recalculateResult(result);
  return true;
}

function updateGradeSummary(result) {
  document.querySelector("#gradeScore").textContent = formatPoints(result.score);
  document.querySelector("#gradeMaximum").textContent = `/ ${formatPoints(result.maxScore)} pontos`;
  document.querySelector("#gradeCorrect").textContent = `${result.correctCount} de ${result.total} questões corretas · ${result.blanks} em branco · ${result.doubles} duplas`;
}

function renderGradeReview(result) {
  const rows = result.questions.map((question, index) => {
    const answer = result.answers[index];
    const correctAnswer = question.answer;
    const currentValue = answer.status === "marked" ? answer.value : answer.status === "double" ? "__double" : "__blank";
    const isCorrect = answer.status === "marked" && answer.value === correctAnswer;
    const rowClass = isCorrect ? "correct" : answer.status === "double" ? "double" : answer.status === "blank" ? "blank" : "wrong";
    const answerLabel = answer.status === "marked" ? answer.value : answer.status === "double" ? "Dupla" : "Em branco";
    const options = [
      `<option value="__blank"${currentValue === "__blank" ? " selected" : ""}>Em branco</option>`,
      `<option value="__double"${currentValue === "__double" ? " selected" : ""}>Dupla</option>`,
      ...LETTERS.slice(0, result.optionCount).map((letter) => `<option value="${letter}"${currentValue === letter ? " selected" : ""}>${letter}</option>`),
    ].join("");
    return `<div class="grade-review-row ${rowClass}" data-question="${index}">
      <span class="grade-question-number">${String(index + 1).padStart(2, "0")}</span>
      <label><span class="sr-only">Resposta do aluno na questão ${index + 1}</span><select class="grade-answer-select${answer.manuallyCorrected ? " edited" : ""}" data-grade-answer="${index}" aria-label="Resposta do aluno, questão ${index + 1}">${options}</select></label>
      <span class="grade-correct-answer" aria-label="Gabarito correto">${correctAnswer}</span>
      <span class="grade-question-points">${isCorrect ? formatPoints(question.points) : "0"} / ${formatPoints(question.points)}</span>
      <span class="sr-only">Lido: ${answerLabel}; correto: ${correctAnswer}</span>
    </div>`;
  }).join("");
  document.querySelector("#gradeReview").innerHTML = `
    <div class="grade-review-head"><span>QUESTÃO</span><span>RESPOSTA LIDA · EDITÁVEL</span><span>GABARITO</span><span>PONTOS</span></div>
    ${rows}`;
}

function renderResults() {
  const empty = document.querySelector("#emptyResults");
  const content = document.querySelector("#resultsContent");
  const exportButton = document.querySelector("#exportButton");
  empty.hidden = state.results.length > 0;
  content.hidden = state.results.length === 0;
  exportButton.disabled = state.results.length === 0;
  if (!state.results.length) return;

  const averageScore = state.results.reduce((sum, item) => sum + item.score, 0) / state.results.length;
  const averageMaximum = state.results.reduce((sum, item) => sum + item.maxScore, 0) / state.results.length;
  const totalCorrect = state.results.reduce((sum, item) => sum + item.correctCount, 0);
  const totalQuestions = state.results.reduce((sum, item) => sum + item.total, 0);
  document.querySelector("#resultsSummary").innerHTML = `
    <div class="summary-item"><span>Folhas corrigidas</span><b>${state.results.length}</b></div>
    <div class="summary-item"><span>Nota média</span><b>${formatPoints(averageScore)}<small> / ${formatPoints(averageMaximum)}</small></b></div>
    <div class="summary-item"><span>Acertos no total</span><b>${totalCorrect}<small> / ${totalQuestions}</small></b></div>`;
  document.querySelector("#resultsBody").innerHTML = state.results.map((result) => `
    <tr>
      <td>${escapeHtml(result.label)}</td>
      <td>${result.correctCount} / ${result.total}</td>
      <td>${result.blanks}</td>
      <td>${result.doubles}</td>
      <td>${formatPoints(result.score)} / ${formatPoints(result.maxScore)}</td>
      <td><button class="row-link" type="button" data-detail="${result.id}">Ver respostas</button><button class="row-link" type="button" data-remove="${result.id}" aria-label="Remover ${escapeHtml(result.label)}">Remover</button></td>
    </tr>`).join("");
  renderDetail();
}

function renderDetail(id = null) {
  const panel = document.querySelector("#detailPanel");
  const result = state.results.find((item) => item.id === id);
  if (!result) {
    panel.hidden = true;
    panel.innerHTML = "";
    return;
  }
  const chips = result.answers.map((answer, index) => {
    const correctAnswer = result.questions[index].answer;
    const points = result.questions[index].points;
    const cssState = answer.status === "double" ? "double" : answer.status === "blank" ? "" : answer.value === correctAnswer ? "correct" : "wrong";
    const response = answer.status === "double" ? "Dupla" : answer.status === "blank" ? "Em branco" : answer.value;
    const expected = correctAnswer || "—";
    return `<div class="review-chip ${cssState}"><span>QUESTÃO ${String(index + 1).padStart(2, "0")}</span><b>${response} · gabarito ${expected}</b><small>${formatPoints(points)} pontos</small></div>`;
  }).join("");
  panel.innerHTML = `<div class="detail-title"><div><h3>${escapeHtml(result.label)}</h3><p>${escapeHtml(result.title)} · nota ${formatPoints(result.score)} de ${formatPoints(result.maxScore)} pontos</p></div><button type="button" id="closeDetail" aria-label="Fechar detalhe">Fechar</button></div><div class="answer-review">${chips}</div>`;
  panel.hidden = false;
}

function exportCsv() {
  if (!state.results.length) return;
  const escapeCsv = (value) => `"${String(value).replace(/"/g, '""')}"`;
  const rows = [["Identificação", "Avaliação", "Acertos", "Questões", "Em branco", "Duplas", "Nota", "Valor máximo", "Data"]];
  state.results.forEach((result) => rows.push([
    result.label,
    result.title,
    result.correctCount,
    result.total,
    result.blanks,
    result.doubles,
    result.score,
    result.maxScore,
    result.createdAt.toLocaleString("pt-BR"),
  ]));
  const csv = `\uFEFF${rows.map((row) => row.map(escapeCsv).join(";")).join("\r\n")}`;
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  link.download = "resultados-folha-clara.csv";
  link.click();
  URL.revokeObjectURL(link.href);
}

elements.answerKey.addEventListener("click", (event) => {
  const button = event.target.closest("[data-answer]");
  if (!button) return;
  const question = Number(button.dataset.question);
  const answer = button.dataset.answer;
  state.answers[question] = state.answers[question] === answer ? null : answer;
  invalidateSavedExam();
  renderKey();
});
elements.answerKey.addEventListener("input", (event) => {
  const input = event.target.closest("[data-points]");
  if (!input) return;
  state.points[Number(input.dataset.points)] = input.value === "" ? Number.NaN : Number(input.value);
  invalidateSavedExam();
});

elements.questionCount.addEventListener("change", () => updateConfig());
elements.questionCount.addEventListener("blur", () => updateConfig());
document.querySelector("#questionMinus").addEventListener("click", () => updateConfig(state.questionCount - 1));
document.querySelector("#questionPlus").addEventListener("click", () => updateConfig(state.questionCount + 1));
elements.optionCount.addEventListener("change", () => updateConfig());
elements.examTitle.addEventListener("input", () => {
  state.title = elements.examTitle.value;
  invalidateSavedExam();
});
document.querySelector("#clearKey").addEventListener("click", () => {
  state.answers.fill(null);
  invalidateSavedExam();
  renderKey();
});
document.querySelector("#fillKey").addEventListener("click", () => {
  state.answers = state.answers.map((_, index) => LETTERS[(index * 3 + 1) % state.optionCount]);
  invalidateSavedExam();
  renderKey();
});
document.querySelector("#saveExamButton").addEventListener("click", saveExam);
document.querySelector("#downloadButton").addEventListener("click", downloadImage);
document.querySelector("#gradeDone").addEventListener("click", () => document.querySelector("#gradeDialog").close());
document.querySelector("#gradeReview").addEventListener("change", (event) => {
  const select = event.target.closest("[data-grade-answer]");
  if (!select) return;
  const questionIndex = Number(select.dataset.gradeAnswer);
  const result = state.results.find((item) => item.id === state.activeGradeId);
  if (!result || !result.answers[questionIndex]) return;
  if (!correctDetectedAnswer(result, questionIndex, select.value)) return;
  updateGradeSummary(result);
  renderGradeReview(result);
  renderResults();
});
document.querySelectorAll(".workflow-tab").forEach((tab) => tab.addEventListener("click", () => showView(tab.dataset.view)));
document.querySelectorAll("[data-go]").forEach((button) => button.addEventListener("click", () => showView(button.dataset.go)));
elements.cameraButton.addEventListener("click", startCamera);
elements.captureButton.addEventListener("click", captureCamera);
elements.imageUpload.addEventListener("change", (event) => readUploadedImage(event.target.files[0]));
document.querySelector("#exportButton").addEventListener("click", exportCsv);
document.querySelector("#resultsBody").addEventListener("click", (event) => {
  const detailButton = event.target.closest("[data-detail]");
  const removeButton = event.target.closest("[data-remove]");
  if (detailButton) renderDetail(Number(detailButton.dataset.detail));
  if (removeButton) {
    const resultId = Number(removeButton.dataset.remove);
    state.results = state.results.filter((item) => item.id !== resultId);
    document.querySelector("#scanCount").textContent = state.results.length;
    document.querySelector("#scanCounter").textContent = `${state.results.length} ${state.results.length === 1 ? "folha lida" : "folhas lidas"}`;
    renderResults();
  }
});
document.querySelector("#detailPanel").addEventListener("click", (event) => {
  if (event.target.id === "closeDetail") renderDetail();
});
document.querySelectorAll("[data-auth-mode]").forEach((button) => {
  button.addEventListener("click", () => setAuthMode(button.dataset.authMode));
});
document.querySelector("#authForm").addEventListener("submit", submitAuthentication);
document.querySelector("#logoutButton").addEventListener("click", logout);
document.querySelector("#libraryBody").addEventListener("click", (event) => {
  const openButton = event.target.closest("[data-open-exam]");
  const deleteButton = event.target.closest("[data-delete-exam]");
  if (openButton) openSavedExam(openButton.dataset.openExam);
  if (deleteButton) deleteSavedExam(deleteButton.dataset.deleteExam);
});
window.addEventListener("beforeunload", () => {
  state.cameraStream?.getTracks().forEach((track) => track.stop());
});

renderKey();
renderSheet();
initializeAccount();