require("dotenv").config();

const crypto = require("node:crypto");
const bcrypt = require("bcryptjs");
const cors = require("cors");
const express = require("express");
const { rateLimit } = require("express-rate-limit");
const multer = require("multer");
const mysql = require("mysql2/promise");
const { decodeOmrImage, readOmrAnswers } = require("./omr");

const app = express();
const port = Number(process.env.API_PORT || 3000);
const trustProxyHops = Number(process.env.TRUST_PROXY_HOPS ?? 1);
if (!Number.isInteger(trustProxyHops) || trustProxyHops < 0) {
  throw new Error("TRUST_PROXY_HOPS deve ser um número inteiro maior ou igual a zero.");
}
app.set("trust proxy", trustProxyHops);
const options = ["A", "B", "C", "D", "E"];
const sessionCookie = "folha.sid";
const sessionDurationDays = 7;
const configuredOrigins = new Set((process.env.FRONTEND_ORIGINS || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean));

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 3306),
  database: process.env.DB_NAME,
  user: process.env.DB_USER,
  password: process.env.DB_PASS,
  waitForConnections: true,
  connectionLimit: 10,
  decimalNumbers: true,
});

function isAllowedOrigin(origin) {
  if (configuredOrigins.has(origin)) return true;
  try {
    const url = new URL(origin);
    if (!["http:", "https:"].includes(url.protocol)) return false;
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    if (["localhost", "127.0.0.1", "::1"].includes(hostname) || hostname.endsWith(".localhost")) return true;
    const octets = hostname.split(".").map(Number);
    if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return false;
    return octets[0] === 10
      || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
      || (octets[0] === 192 && octets[1] === 168);
  } catch {
    return false;
  }
}

app.use(cors({
  origin(origin, callback) {
    if (!origin || isAllowedOrigin(origin)) return callback(null, true);
    return callback(null, false);
  },
  credentials: true,
}));
app.use(express.json({ limit: "32kb" }));

function readSessionToken(request) {
  const cookies = request.headers.cookie?.split(";") || [];
  const value = cookies.map((cookie) => cookie.trim()).find((cookie) => cookie.startsWith(`${sessionCookie}=`))?.slice(sessionCookie.length + 1);
  return value && /^[a-f0-9]{64}$/i.test(value) ? value : null;
}

function setSessionCookie(response, token) {
  const secure = process.env.NODE_ENV === "production";
  const sameSite = secure ? "None" : "Lax";
  response.setHeader("Set-Cookie", `${sessionCookie}=${token}; HttpOnly; SameSite=${sameSite}; Path=/; Max-Age=${sessionDurationDays * 86400}${secure ? "; Secure" : ""}`);
}

function clearSessionCookie(response) {
  const secure = process.env.NODE_ENV === "production";
  response.setHeader("Set-Cookie", `${sessionCookie}=; HttpOnly; SameSite=${secure ? "None" : "Lax"}; Path=/; Max-Age=0${secure ? "; Secure" : ""}`);
}

async function requireAuthentication(request, response, next) {
  const token = readSessionToken(request);
  if (!token) return sendError(response, 401, "Entre na sua conta para continuar.");
  try {
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const [sessions] = await pool.execute(
      "SELECT user_id AS userId FROM auth_sessions WHERE session_hash = ? AND expires_at > NOW()",
      [tokenHash],
    );
    if (!sessions.length) {
      clearSessionCookie(response);
      return sendError(response, 401, "Sua sessão expirou. Entre novamente.");
    }
    request.userId = sessions[0].userId;
    return next();
  } catch {
    return sendError(response, 503, "Não foi possível validar sua sessão.");
  }
}

async function createSession(userId, response) {
  const token = crypto.randomBytes(32).toString("hex");
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  await pool.execute(
    `INSERT INTO auth_sessions (session_hash, user_id, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ${sessionDurationDays} DAY))`,
    [tokenHash, userId],
  );
  setSessionCookie(response, token);
}

const authenticationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Muitas tentativas. Aguarde alguns minutos e tente novamente." },
});

const scanLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Limite de leituras atingido. Aguarde alguns minutos e tente novamente." },
});

const scanUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 1, fields: 1, fieldSize: 120 },
  fileFilter(_request, file, callback) {
    if (["image/jpeg", "image/png", "image/webp"].includes(file.mimetype)) return callback(null, true);
    return callback(new Error("Envie uma imagem JPG, PNG ou WebP."));
  },
});

function publicUser(user) {
  return { id: user.id, name: user.name, email: user.email };
}

function validateExam(body) {
  if (!body || typeof body !== "object") return "Informe os dados da prova.";
  const title = typeof body.title === "string" ? body.title.trim() : "";
  const questionCount = Number(body.questionCount);
  const optionCount = Number(body.optionCount);
  const questions = body.questions;
  if (!title || title.length > 100) return "Informe um nome de prova com até 100 caracteres.";
  if (!Number.isInteger(questionCount) || questionCount < 5 || questionCount > 60) return "A prova deve ter de 5 a 60 questões.";
  if (![4, 5].includes(optionCount)) return "A prova deve ter 4 ou 5 alternativas.";
  if (!Array.isArray(questions) || questions.length !== questionCount) return "Informe o gabarito e o valor de cada questão.";
  for (const [index, question] of questions.entries()) {
    if (!question || typeof question !== "object") return `Informe os dados da questão ${index + 1}.`;
    if (!options.slice(0, optionCount).includes(question.answer)) return `Selecione a alternativa correta da questão ${index + 1}.`;
    const points = Number(question.points);
    if (!Number.isFinite(points) || points <= 0 || points > 1000 || Math.abs(points * 100 - Math.round(points * 100)) > 1e-8) {
      return `O valor da questão ${index + 1} deve ser maior que zero, até 1000 e ter no máximo duas casas decimais.`;
    }
  }
  return null;
}

function sendError(response, status, message) {
  response.status(status).json({ error: message });
}

app.get("/api/health", async (_request, response) => {
  try {
    await pool.query("SELECT 1");
    response.json({ status: "ok", database: "connected" });
  } catch {
    sendError(response, 503, "Não foi possível conectar ao banco de dados.");
  }
});

app.post("/api/auth/register", authenticationLimiter, async (request, response) => {
  const name = typeof request.body?.name === "string" ? request.body.name.trim() : "";
  const email = typeof request.body?.email === "string" ? request.body.email.trim().toLowerCase() : "";
  const password = typeof request.body?.password === "string" ? request.body.password : "";
  if (!name || name.length > 80) return sendError(response, 400, "Informe seu nome com até 80 caracteres.");
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sendError(response, 400, "Informe um e-mail válido.");
  if (password.length < 8 || Buffer.byteLength(password, "utf8") > 72) return sendError(response, 400, "A senha deve ter pelo menos 8 caracteres.");

  try {
    const user = { id: crypto.randomUUID(), name, email };
    const passwordHash = await bcrypt.hash(password, 12);
    await pool.execute(
      "INSERT INTO users (id, name, email, password_hash) VALUES (?, ?, ?, ?)",
      [user.id, user.name, user.email, passwordHash],
    );
    await createSession(user.id, response);
    response.status(201).json({ user: publicUser(user) });
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY") return sendError(response, 409, "Já existe uma conta com este e-mail.");
    sendError(response, 500, "Não foi possível criar a conta.");
  }
});

app.post("/api/auth/login", authenticationLimiter, async (request, response) => {
  const email = typeof request.body?.email === "string" ? request.body.email.trim().toLowerCase() : "";
  const password = typeof request.body?.password === "string" ? request.body.password : "";
  if (!email || !password) return sendError(response, 400, "Informe e-mail e senha.");
  try {
    const [users] = await pool.execute(
      "SELECT id, name, email, password_hash AS passwordHash FROM users WHERE email = ?",
      [email],
    );
    const user = users[0];
    if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
      return sendError(response, 401, "E-mail ou senha incorretos.");
    }
    await createSession(user.id, response);
    response.json({ user: publicUser(user) });
  } catch {
    sendError(response, 500, "Não foi possível iniciar a sessão.");
  }
});

app.get("/api/auth/me", requireAuthentication, async (request, response) => {
  try {
    const [users] = await pool.execute(
      "SELECT id, name, email FROM users WHERE id = ?",
      [request.userId],
    );
    if (!users.length) return sendError(response, 401, "Esta conta não está mais disponível.");
    response.json({ user: publicUser(users[0]) });
  } catch {
    sendError(response, 500, "Não foi possível carregar sua conta.");
  }
});

app.post("/api/auth/logout", async (request, response) => {
  const token = readSessionToken(request);
  if (token) {
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    await pool.execute("DELETE FROM auth_sessions WHERE session_hash = ?", [tokenHash]).catch(() => {});
  }
  clearSessionCookie(response);
  response.status(204).end();
});

app.get("/api/exams", requireAuthentication, async (request, response) => {
  try {
    const [exams] = await pool.execute(`
      SELECT e.id, e.title, e.question_count AS questionCount,
        e.option_count AS optionCount, e.created_at AS createdAt,
        COALESCE(SUM(q.points), 0) AS maxPoints
      FROM exams e
      LEFT JOIN exam_questions q ON q.exam_id = e.id
      WHERE e.owner_id = ?
      GROUP BY e.id
      ORDER BY e.created_at DESC
    `, [request.userId]);
    response.json({ exams });
  } catch {
    sendError(response, 500, "Não foi possível carregar suas provas.");
  }
});

app.post("/api/exams", requireAuthentication, async (request, response) => {
  const validationError = validateExam(request.body);
  if (validationError) return sendError(response, 400, validationError);

  let connection;
  try {
    connection = await pool.getConnection();
    const id = crypto.randomUUID();
    const { title, questionCount, optionCount, questions } = request.body;
    await connection.beginTransaction();
    await connection.execute(
      "INSERT INTO exams (id, owner_id, title, question_count, option_count) VALUES (?, ?, ?, ?, ?)",
      [id, request.userId, title.trim(), questionCount, optionCount],
    );
    await connection.query(
      "INSERT INTO exam_questions (exam_id, question_number, correct_option, points) VALUES ?",
      [questions.map((question, index) => [id, index + 1, question.answer, Number(question.points)])],
    );
    await connection.commit();
    response.status(201).json({ id, title: title.trim(), questionCount, optionCount });
  } catch {
    if (connection) await connection.rollback();
    sendError(response, 500, "Não foi possível salvar a prova no banco de dados.");
  } finally {
    connection?.release();
  }
});

app.get("/api/exams/:id", requireAuthentication, async (request, response) => {
  if (!/^[\da-f-]{36}$/i.test(request.params.id)) return sendError(response, 400, "Identificador de prova inválido.");
  try {
    const [exams] = await pool.execute(
      "SELECT id, title, question_count AS questionCount, option_count AS optionCount FROM exams WHERE id = ? AND owner_id = ?",
      [request.params.id, request.userId],
    );
    if (!exams.length) return sendError(response, 404, "Esta prova não foi encontrada na sua conta.");
    const [questions] = await pool.execute(
      "SELECT question_number AS number, correct_option AS answer, points FROM exam_questions WHERE exam_id = ? ORDER BY question_number",
      [request.params.id],
    );
    response.json({ ...exams[0], questions });
  } catch {
    sendError(response, 500, "Não foi possível consultar a prova no banco de dados.");
  }
});

app.post("/api/scan", requireAuthentication, scanLimiter, scanUpload.single("image"), async (request, response) => {
  if (!request.file) return sendError(response, 400, "Selecione uma imagem para corrigir.");
  try {
    const decoded = await decodeOmrImage(request.file.buffer);
    const [exams] = await pool.execute(
      "SELECT id, title, question_count AS questionCount, option_count AS optionCount FROM exams WHERE id = ? AND owner_id = ?",
      [decoded.examId, request.userId],
    );
    if (!exams.length) return sendError(response, 404, "A prova deste cartão não foi encontrada na sua conta.");
    const [questions] = await pool.execute(
      "SELECT question_number AS number, correct_option AS answer, points FROM exam_questions WHERE exam_id = ? ORDER BY question_number",
      [decoded.examId],
    );
    if (questions.length !== Number(exams[0].questionCount)) {
      return sendError(response, 422, "O gabarito salvo está incompleto e não pode ser corrigido.");
    }
    const detected = await readOmrAnswers(decoded, Number(exams[0].questionCount), Number(exams[0].optionCount));
    const correctCount = detected.reduce((total, answer, index) => total + (answer.status === "marked" && questions[index].answer === answer.value ? 1 : 0), 0);
    const score = detected.reduce((total, answer, index) => total + (answer.status === "marked" && questions[index].answer === answer.value ? Number(questions[index].points) : 0), 0);
    const maxScore = questions.reduce((total, question) => total + Number(question.points), 0);
    response.json({
      exam: {
        id: exams[0].id,
        title: exams[0].title,
        questionCount: Number(exams[0].questionCount),
        optionCount: Number(exams[0].optionCount),
      },
      answers: detected,
      questions,
      correctCount,
      score,
      maxScore,
      blanks: detected.filter((answer) => answer.status === "blank").length,
      doubles: detected.filter((answer) => answer.status === "double").length,
    });
  } catch (error) {
    const userMessage = [
      "Não encontrei o QR.",
      "O QR não pertence a um cartão Folha Clara válido.",
      "Não encontrei as quatro marcas de alinhamento.",
    ].find((message) => error.message?.startsWith(message));
    sendError(response, 422, userMessage || "Não foi possível ler a imagem. Envie uma foto nítida do cartão completo.");
  }
});

app.use((error, _request, response, _next) => {
  if (error instanceof multer.MulterError) {
    const message = error.code === "LIMIT_FILE_SIZE"
      ? "A imagem ultrapassa o limite de 8 MB. Reduza o tamanho e tente novamente."
      : "Envie somente um arquivo de imagem por leitura.";
    return sendError(response, 413, message);
  }
  if (error.message === "Envie uma imagem JPG, PNG ou WebP.") return sendError(response, 415, error.message);
  return sendError(response, 500, "Ocorreu um erro ao processar a requisição.");
});

app.delete("/api/exams/:id", requireAuthentication, async (request, response) => {
  if (!/^[\da-f-]{36}$/i.test(request.params.id)) return sendError(response, 400, "Identificador de prova inválido.");
  try {
    const [result] = await pool.execute(
      "DELETE FROM exams WHERE id = ? AND owner_id = ?",
      [request.params.id, request.userId],
    );
    if (!result.affectedRows) return sendError(response, 404, "Esta prova não foi encontrada na sua conta.");
    response.status(204).end();
  } catch {
    sendError(response, 500, "Não foi possível remover a prova.");
  }
});

async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id CHAR(36) NOT NULL PRIMARY KEY,
      name VARCHAR(80) NOT NULL,
      email VARCHAR(254) NOT NULL UNIQUE,
      password_hash VARCHAR(255) NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS exams (
      id CHAR(36) NOT NULL PRIMARY KEY,
      owner_id CHAR(36) NULL,
      title VARCHAR(100) NOT NULL,
      question_count SMALLINT UNSIGNED NOT NULL,
      option_count TINYINT UNSIGNED NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_exams_owner_id (owner_id),
      CONSTRAINT fk_exams_owner FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  const [ownerColumns] = await pool.query("SHOW COLUMNS FROM exams LIKE 'owner_id'");
  if (!ownerColumns.length) {
    await pool.query(`
      ALTER TABLE exams
        ADD COLUMN owner_id CHAR(36) NULL AFTER id,
        ADD INDEX idx_exams_owner_id (owner_id),
        ADD CONSTRAINT fk_exams_owner FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
    `);
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS exam_questions (
      exam_id CHAR(36) NOT NULL,
      question_number SMALLINT UNSIGNED NOT NULL,
      correct_option CHAR(1) NOT NULL,
      points DECIMAL(8, 2) NOT NULL,
      PRIMARY KEY (exam_id, question_number),
      CONSTRAINT fk_exam_questions_exam FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS auth_sessions (
      session_hash CHAR(64) NOT NULL PRIMARY KEY,
      user_id CHAR(36) NOT NULL,
      expires_at DATETIME NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_auth_sessions_expiration (expires_at),
      CONSTRAINT fk_auth_sessions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query("DELETE FROM auth_sessions WHERE expires_at <= NOW()");
}

initializeDatabase()
  .then(() => app.listen(port, "0.0.0.0", () => console.log(`API Folha Clara ativa na porta ${port}.`)))
  .catch((error) => {
    console.error("Falha ao inicializar o banco de dados. Confira as variáveis DB_* no backend/.env.");
    process.exitCode = 1;
    pool.end().catch(() => {});
  });