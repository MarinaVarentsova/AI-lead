// Run with Node 22.15+ after pnpm install. No external service is contacted.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

const root = new URL("../../", import.meta.url); const require = createRequire(new URL("package.json", root));
const ts = require("typescript");
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith("@workspace/domain/")) return { url: new URL(`packages/domain/src/${specifier.slice(18)}/index.ts`, root).href, shortCircuit: true };
    if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) for (const suffix of [".ts", "/index.ts"]) {
      const url = new URL(specifier + suffix, context.parentURL); if (existsSync(url)) return { url: url.href, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.startsWith("file:") && url.endsWith(".ts")) return { format: "module", shortCircuit: true,
      source: ts.transpileModule(readFileSync(new URL(url), "utf8"), { fileName: fileURLToPath(url),
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText };
    return next(url, context);
  },
});

const originalFetch = globalThis.fetch;
try {
  const { createArtemRuntime, loadArtemKnowledge } = await import(new URL("apps/api/src/ai/artem-runtime.ts", root));
  const { YandexAIProvider } = await import(new URL("apps/api/src/ai/yandex-provider.ts", root));
  const instruction = await loadArtemKnowledge();
  const runtime = createArtemRuntime(instruction, new YandexAIProvider({
    AI_PROVIDER: "yandex", YANDEX_AI_MODEL: "gpt://test/model", YANDEX_AI_API_KEY: "local-test",
  }), { async research() { return { sources: [], fallbackReason: "not_configured", latencyMs: 0 }; } });
  let payload;
  globalThis.fetch = async (_url, request) => {
    payload = JSON.parse(request.body);
    return Response.json({ result: { alternatives: [{ status: "ALTERNATIVE_STATUS_FINAL",
      message: { text: JSON.stringify({ message: "Тестовый ответ модели." }) } }] } });
  };
  const history = [];
  for (const question of ["Я сметчик", "Сколько стоит Премиум?", "Что входит в Премиум + ИЖС?",
    "А сколько учиться на среднем?", "Сравните все тарифы", "Мне не подходит", "А другое?"]) {
    payload = undefined;
    const reply = await runtime.reply(runtime.prepareDialogue(question, history), history);
    assert.equal(reply.message, "Тестовый ответ модели.", question);
    assert.equal(reply.isAI, true);
    assert.equal(payload.messages[0].role, "system");
    assert.ok(payload.messages[0].text.startsWith(instruction));
    assert.deepEqual(payload.messages.slice(1, -1), history.map(({ role, message }) => ({ role, text: message })));
    assert.equal(JSON.parse(payload.messages.at(-1).text).question, question);
    history.push({ role: "user", message: question }, { role: "assistant", message: reply.message });
  }
  globalThis.fetch = async () => new Response("Unavailable", { status: 503 });
  const unavailable = await runtime.reply(runtime.prepareDialogue("Сколько стоит Премиум?", history), history);
  assert.equal(unavailable.fallbackReason, "AI_REQUEST_FAILED");
  assert.doesNotMatch(unavailable.message, /₽|56 000/);
  console.log("PASS: complete instruction, ordered history beyond six turns, model-first routing and provider failure.");
} finally {
  globalThis.fetch = originalFetch;
  hooks.deregister();
}
