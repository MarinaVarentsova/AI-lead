import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const root = new URL("../../", import.meta.url);
const require = createRequire(new URL("package.json", root));
const apiRequire = createRequire(new URL("apps/api/package.json", root));
const ts = require("typescript");
const { drizzle } = apiRequire("drizzle-orm/pglite");
const pg = new PGlite();
globalThis.__managerContextDb = drizzle(pg);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@workspace/db") return { url: "manager-context:db", shortCircuit: true };
    if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
      for (const suffix of [".ts", "/index.ts"]) {
        const url = new URL(specifier + suffix, context.parentURL);
        if (existsSync(url)) return { url: url.href, shortCircuit: true };
      }
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === "manager-context:db") return { format: "module", shortCircuit: true, source:
      `export const db = globalThis.__managerContextDb;
       export * from ${JSON.stringify(new URL("packages/db/src/schema/ai-sessions.ts", root).href)};` };
    if (url.startsWith("file:") && url.endsWith(".ts")) return { format: "module", shortCircuit: true,
      source: ts.transpileModule(readFileSync(new URL(url), "utf8"), { fileName: fileURLToPath(url),
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText };
    return next(url, context);
  },
});

const response = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
const log = { info() {}, warn() {}, error() {} };

try {
  await pg.exec(`
    CREATE TABLE ai_sessions (id uuid PRIMARY KEY, session_key text NOT NULL UNIQUE, first_page_url text,
      utm_source text, utm_medium text, utm_campaign text, utm_content text, utm_term text,
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    CREATE TABLE ai_dialogue (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), session_id uuid NOT NULL REFERENCES ai_sessions(id),
      message_order integer NOT NULL, speaker text NOT NULL, stage text NOT NULL, message_type text NOT NULL,
      text text NOT NULL, created_at timestamptz DEFAULT now(), UNIQUE(session_id,message_order));
    CREATE TABLE ai_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), session_id uuid NOT NULL REFERENCES ai_sessions(id),
      event_type text NOT NULL, event_data jsonb, created_at timestamptz DEFAULT now());
  `);
  const [{ buildManagerLeadContext, MANAGER_LEAD_SUMMARY_PROMPT }, { default: router }, { YandexAIProvider }] = await Promise.all([
    import(new URL("apps/api/src/services/manager-lead-context.ts", root)),
    import(new URL("apps/api/src/routes/manager-lead-context.ts", root)),
    import(new URL("apps/api/src/ai/yandex-provider.ts", root)),
  ]);
  assert.match(MANAGER_LEAD_SUMMARY_PROMPT, /Не придумывай намерение купить, бюджет, степень готовности/);
  assert.match(MANAGER_LEAD_SUMMARY_PROMPT, /Максимум 1000 символов/);

  const sessionId = randomUUID();
  await pg.query(`INSERT INTO ai_sessions(id,session_key,created_at,first_page_url,utm_source,utm_medium,utm_campaign,utm_content,utm_term)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [sessionId, "manager-context", "2026-09-22T10:00:00.000Z",
    "https://artem.inobr-expert.ru/?utm_source=yandex&utm_medium=cpc&utm_campaign=stroiexpert&utm_content=hero&utm_term=expert&gclid=g-first&yclid=y-first",
    "yandex", "cpc", "stroiexpert", "hero", "expert"]);
  const recommendation = "В вашем случае основная рекомендация — «Стройэксперт». Она связана с работой с документацией и экспертными заключениями.";
  const rows = [
    ["artem", "diagnostic", "diagnostic_question", "В какой сфере вы сейчас работаете?"],
    ["user", "diagnostic", "diagnostic_answer", "Проектирование и сметы"],
    ["artem", "diagnostic", "diagnostic_question", "Какая у вас роль?"],
    ["user", "diagnostic", "diagnostic_answer", "Инженер, проектировщик или сметчик"],
    ["artem", "diagnostic", "diagnostic_question", "Какое у вас образование?"],
    ["user", "diagnostic", "diagnostic_answer", "Высшее"],
    ["artem", "diagnostic", "diagnostic_question", "С какими задачами вы хотите работать?"],
    ["user", "diagnostic", "diagnostic_answer", "Судебные строительно-технические экспертизы"],
    ["artem", "recommendation", "recommendation", recommendation],
    ["user", "consultation", "user_question", "Сколько стоит обучение?"],
    ["artem", "consultation", "artem_answer", "Есть четыре тарифа с подтверждёнными ценами."],
    ["user", "consultation", "user_question", "Какой документ я получу?"],
    ["artem", "consultation", "artem_answer", "Диплом о профессиональной переподготовке."],
    ["evaluator", "tester", "evaluation", "Скрытая оценка не должна попасть в transcript"],
  ];
  for (const [index, row] of rows.entries()) await pg.query(
    "INSERT INTO ai_dialogue(session_id,message_order,speaker,stage,message_type,text) VALUES($1,$2,$3,$4,$5,$6)",
    [sessionId, index + 1, ...row]);
  await pg.query("INSERT INTO ai_events(session_id,event_type,event_data) VALUES($1,$2,$3)", [sessionId,
    "manager_contact_click", JSON.stringify({ referrer: "https://inobr-expert.ru/", artemEntrySource: "artem_web",
      artemEntryContent: "diagnostic_question_01", managerCtaSource: "recommendation",
      managerCtaContent: "manager_contact_button" })]);

  let summaryInput;
  YandexAIProvider.prototype.generateStructured = async (prompt, input) => {
    assert.equal(prompt, MANAGER_LEAD_SUMMARY_PROMPT); summaryInput = input;
    return { summary: "Пользователь работает с проектированием и уточнил стоимость и документ. Диалог завершён ответом о дипломе." };
  };
  const context = await buildManagerLeadContext(sessionId);
  assert.equal(context.recommendationText, recommendation);
  assert.equal(context.recommendedProgram, "Стройэксперт");
  assert.deepEqual(context.diagnostic, { currentArea: "Проектирование и сметы",
    currentRole: "Инженер, проектировщик или сметчик", educationStatus: "Высшее",
    targetTasks: "Судебные строительно-технические экспертизы" });
  assert.deepEqual(context.transcript.slice(-4), [
    { role: "user", text: "Сколько стоит обучение?" },
    { role: "assistant", text: "Есть четыре тарифа с подтверждёнными ценами." },
    { role: "user", text: "Какой документ я получу?" },
    { role: "assistant", text: "Диплом о профессиональной переподготовке." },
  ]);
  assert.equal(context.transcript.length, 13);
  assert.deepEqual(context.transcript[0], { role: "assistant", text: "В какой сфере вы сейчас работаете?" });
  assert.equal(context.transcript.some(turn => turn.text.includes("Скрытая оценка")), false);
  assert.equal(context.summarySource, "ai"); assert.equal(context.knowledgeBaseVersion, "inobr-artem-v4.6");
  assert.equal(context.createdAt, "2026-09-22T10:00:00.000Z");
  assert.deepEqual({ utmSource: context.utmSource, utmMedium: context.utmMedium,
    utmCampaign: context.utmCampaign, utmContent: context.utmContent, utmTerm: context.utmTerm,
    gclid: context.gclid, yclid: context.yclid }, { utmSource: "yandex", utmMedium: "cpc",
    utmCampaign: "stroiexpert", utmContent: "hero", utmTerm: "expert", gclid: "g-first", yclid: "y-first" });
  assert.equal(context.landingUrl.includes("utm_source=yandex"), true);
  assert.equal(context.referrer, "https://inobr-expert.ru/");
  assert.deepEqual({ artemEntrySource: context.artemEntrySource, artemEntryContent: context.artemEntryContent,
    managerCtaSource: context.managerCtaSource, managerCtaContent: context.managerCtaContent }, {
    artemEntrySource: "artem_web", artemEntryContent: "diagnostic_question_01",
    managerCtaSource: "recommendation", managerCtaContent: "manager_contact_button",
  });
  assert.equal(summaryInput.recommendationText, recommendation);
  assert.equal(summaryInput.transcript.length, 4);
  assert.equal(JSON.stringify(summaryInput).includes("Скрытая оценка"), false);

  YandexAIProvider.prototype.generateStructured = async () => { throw new Error("provider unavailable"); };
  const fallback = await buildManagerLeadContext(sessionId);
  assert.equal(fallback.summarySource, "fallback"); assert.match(fallback.dialogSummary, /задал 2 дополнительных вопросов/);

  const emptySession = randomUUID();
  await pg.query("INSERT INTO ai_sessions(id,session_key) VALUES($1,$2)", [emptySession, "empty-context"]);
  for (const [index, row] of rows.slice(0, 9).entries()) await pg.query(
    "INSERT INTO ai_dialogue(session_id,message_order,speaker,stage,message_type,text) VALUES($1,$2,$3,$4,$5,$6)",
    [emptySession, index + 1, ...row]);
  const withoutFollowups = await buildManagerLeadContext(emptySession);
  assert.equal(withoutFollowups.transcript.length, 9);
  assert.deepEqual(withoutFollowups.transcript.at(-1), { role: "assistant", text: recommendation });
  assert.match(withoutFollowups.dialogSummary, /задал 0 дополнительных вопросов/);

  const auth = router.stack.find(layer => !layer.route).handle;
  const handler = router.stack.find(layer => layer.route?.path === "/internal/manager-lead-context/:sessionId").route.stack[0].handle;
  async function invoke(id, token) {
    const req = { params: { sessionId: id }, get: name => name === "X-Internal-Tester-Token" ? token : undefined, log };
    const res = response(); let next;
    auth(req, res, () => { next = handler(req, res); });
    if (next) await next;
    return res;
  }
  process.env.INTERNAL_TESTER_ENABLED = "true"; process.env.INTERNAL_TESTER_TOKEN = "internal-secret";
  assert.equal((await invoke(sessionId, "wrong")).statusCode, 401);
  assert.equal((await invoke(randomUUID(), "internal-secret")).statusCode, 404);
  assert.equal((await invoke(sessionId, "internal-secret")).statusCode, 200);

  const pending = randomUUID();
  await pg.query("INSERT INTO ai_sessions(id,session_key) VALUES($1,$2)", [pending, "pending-context"]);
  assert.equal((await invoke(pending, "internal-secret")).statusCode, 200);
  await pg.query("INSERT INTO ai_dialogue(session_id,message_order,speaker,stage,message_type,text) VALUES($1,1,'artem','diagnostic','diagnostic_question','Вопрос')", [pending]);
  assert.equal((await invoke(pending, "internal-secret")).statusCode, 409);

  // Exercise the actual Bitrix form context route without submitting a lead.
  const { default: form } = await import(new URL("apps/api/src/routes/manager-form.ts", root));
  const { formatTelegramManagerLead } = await import(new URL("apps/api/src/services/telegram-manager-notification.ts", root));
  const getComment = form.stack.find(layer => layer.route?.path === "/manager-form/context/:sessionId").route.stack[0].handle;
  const freeId = randomUUID();
  await pg.query("INSERT INTO ai_sessions(id,session_key,utm_source) VALUES($1,$2,$3)", [freeId, "free-chat", "test"]);
  let summaryCalls = 0;
  YandexAIProvider.prototype.generateStructured = async () => { summaryCalls++; return { summary: "Квиз" }; };
  const quizFields = /Не указано|Не определено|См\. диалог|Сфера деятельности|Рекомендация Артёма|Диагностика:|6\. Полный диалог|Служебная запись/;
  async function readComment() {
    const result = response();
    await getComment({ params: { sessionId: freeId }, log }, result);
    assert.equal(result.statusCode, 200);
    const { comment } = result.body;
    assert.doesNotMatch(comment, quizFields);
    assert.ok(comment.includes("Session ID:\n" + freeId));
    assert.match(comment, /Версия базы знаний:/);
    assert.match(comment, /UTM source: test/);
    return comment;
  }
  const direct = await readComment();
  assert.match(direct, /^Обращение без переписки\./);
  assert.doesNotMatch(direct, /Полный диалог|Обсуждали/);
  async function addTurn(order, speaker, type, text) {
    await pg.query("INSERT INTO ai_dialogue(session_id,message_order,speaker,stage,message_type,text) VALUES($1,$2,$3,'consultation',$4,$5)",
      [freeId, order, speaker, type, text]);
  }
  await addTurn(1, "user", "user_question", "Сколько стоит курс?");
  assert.match(await readComment(), /^Полный диалог:\nПользователь: Сколько стоит курс\?/);
  await addTurn(4, "user", "user_question", "Сколько времени займёт обучение?");
  await addTurn(3, "artem", "internal", "Служебная запись");
  await addTurn(2, "artem", "artem_answer", "У «Стройэксперта» есть тариф Премиум + ИЖС.");
  await addTurn(5, "artem", "artem_answer", "Есть варианты на 260 и 520 часов.");
  const comment = await readComment();
  assert.match(comment, /^Обсуждали «Стройэксперт»\.\nПервое сообщение клиента: Сколько стоит курс\?\nПоследнее сообщение клиента: Сколько времени займёт обучение\?/);
  assert.deepEqual(comment.split("Полный диалог:\n")[1].split("\n\nSession ID:")[0].split("\n\n"), [
    "Пользователь: Сколько стоит курс?", "Артём: У «Стройэксперта» есть тариф Премиум + ИЖС.",
    "Пользователь: Сколько времени займёт обучение?", "Артём: Есть варианты на 260 и 520 часов.",
  ]);
  await addTurn(6, "user", "user_question", "А приёмка квартир? " + "Подробности ".repeat(30) + "конец сообщения");
  const free = await buildManagerLeadContext(freeId);
  assert.equal(free.diagnostic, null);
  assert.equal(free.summarySource, "transcript");
  assert.equal(free.recommendedProgram, "");
  assert.match(free.dialogSummary, /«Стройэксперт», «Приёмка квартир»/);
  assert.match(free.dialogSummary, /…$/);
  assert.match(await readComment(), /конец сообщения/);
  const notification = formatTelegramManagerLead(free, { name: "", phone: "", email: "" }).join("\n");
  assert.doesNotMatch(notification, quizFields);
  assert.match(notification, /конец сообщения/);
  assert.equal(summaryCalls, 0);
  console.log("PASS: free consultations, direct forms, Bitrix transcript and attribution without quiz or AI summary.");
  console.log("PASS A-J: deterministic manager context, exact recommendation, labels, chronology, summary/fallback, protected endpoint and transcript filtering.");
} finally {
  hooks.deregister(); await pg.close(); delete globalThis.__managerContextDb;
  delete process.env.INTERNAL_TESTER_ENABLED; delete process.env.INTERNAL_TESTER_TOKEN;
}
