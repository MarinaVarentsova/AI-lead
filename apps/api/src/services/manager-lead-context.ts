import { asc, desc, eq, and } from "drizzle-orm";
import { aiDialogue, aiEvents, aiSessions, db } from "@workspace/db";
import { DIAGNOSTIC_SCHEMA, DiagnosticKnowledgeResolver, SOURCE_VERSION,
  type DiagnosticAnswers, type DiagnosticField } from "@workspace/domain/diagnostic";
import { diagnosticProgram, PROGRAM_NAMES } from "../ai/artem-policy";
import { YandexAIProvider } from "../ai/yandex-provider";
import { logger } from "../lib/logger";
import type { DialogueRow } from "../persistence/artem-repository";
import { internalAttribution, sourceAttribution, type SourceAttribution, type StoredSourceAttribution } from "./source-attribution";

export const MANAGER_LEAD_SUMMARY_PROMPT = `Сформируй краткое описание диалога для менеджера отдела продаж.

Используй ТОЛЬКО переданные данные диагностики, рекомендацию Артёма и диалог после рекомендации.
Не придумывай намерение купить, бюджет, степень готовности, возражения, свойства программы, скидки, гарантии, документы или условия обучения, которых пользователь не сообщал и которых нет в переданных ответах.
Не делай выводов о мотивации пользователя.

Содержание summary:
1. профессиональный или учебный контекст пользователя;
2. какая программа была рекомендована и почему;
3. что пользователь уточнял после рекомендации;
4. какие важные ответы уже получил;
5. на чём закончился разговор.

Пиши кратко и нейтрально, для менеджера. Максимум 1000 символов.
Верни JSON строго вида {"summary":"обычный текст"}.`;

export class ManagerLeadContextError extends Error {
  constructor(readonly code: "SESSION_NOT_FOUND" | "RECOMMENDATION_NOT_READY") { super(code); }
}

export interface ManagerLeadContext extends SourceAttribution {
  sessionId: string;
  recommendedProgram: string;
  recommendationText: string;
  diagnostic: { currentArea: string; currentRole: string; educationStatus: string; targetTasks: string } | null;
  dialogSummary: string;
  transcript: { role: "user" | "assistant"; text: string }[];
  knowledgeBaseVersion: string;
  createdAt: string;
  summarySource: "ai" | "fallback" | "transcript";
}

interface LeadSession extends StoredSourceAttribution { id: string; createdAt: Date | null }
interface ManagerLeadDependencies {
  load(sessionId: string): Promise<{ session: LeadSession; dialogue: DialogueRow[]; managerClick?: unknown } | null>;
  summarize(prompt: string, input: unknown): Promise<unknown>;
  warn(data: Record<string, unknown>, message: string): void;
}

const defaultDependencies: ManagerLeadDependencies = {
  async load(sessionId) {
    const [session] = await db.select({ id: aiSessions.id, createdAt: aiSessions.createdAt,
      firstPageUrl: aiSessions.firstPageUrl, utmSource: aiSessions.utmSource, utmMedium: aiSessions.utmMedium,
      utmCampaign: aiSessions.utmCampaign, utmContent: aiSessions.utmContent, utmTerm: aiSessions.utmTerm,
    }).from(aiSessions)
      .where(eq(aiSessions.id, sessionId)).limit(1);
    if (!session) return null;
    const dialogue = await db.select({ id: aiDialogue.id, sessionId: aiDialogue.sessionId,
      messageOrder: aiDialogue.messageOrder, speaker: aiDialogue.speaker, stage: aiDialogue.stage,
      messageType: aiDialogue.messageType, text: aiDialogue.text, createdAt: aiDialogue.createdAt })
      .from(aiDialogue).where(eq(aiDialogue.sessionId, sessionId)).orderBy(asc(aiDialogue.messageOrder)) as DialogueRow[];
    const [managerClick] = await db.select({ eventData: aiEvents.eventData }).from(aiEvents)
      .where(and(eq(aiEvents.sessionId, sessionId), eq(aiEvents.eventType, "manager_contact_click")))
      .orderBy(desc(aiEvents.createdAt)).limit(1);
    return { session, dialogue, managerClick: managerClick?.eventData };
  },
  summarize: (prompt, input) => new YandexAIProvider().generateStructured(prompt, input),
  warn: (data, message) => { logger.warn(data, message); },
};

const outputKeys = ["currentArea", "currentRole", "educationStatus", "targetTasks"] as const;
const answerKeys = ["current_area", "current_role", "education_status", "target_tasks"] as const;

function diagnosticData(rows: readonly DialogueRow[], sessionId: string, warn: ManagerLeadDependencies["warn"]) {
  const answers = rows.filter(row => row.stage === "diagnostic" && row.messageType === "diagnostic_answer")
    .sort((left, right) => left.messageOrder - right.messageOrder);
  const labels = {} as NonNullable<ManagerLeadContext["diagnostic"]>;
  const codes: Partial<DiagnosticAnswers> = {};
  for (const [index, question] of DIAGNOSTIC_SCHEMA.entries()) {
    const raw = answers[index]?.text?.trim() || "Не указано";
    const otherPrefix = "Другая сфера: ";
    if (question.field === "current_area" && raw.startsWith(otherPrefix)) {
      labels.currentArea = raw.slice(otherPrefix.length).trim() || "Другая сфера";
      codes.current_area = "other"; codes.current_area_other_text = labels.currentArea;
      continue;
    }
    const option = question.options.find(item => item.label === raw || item.code === raw);
    labels[outputKeys[index]!] = option?.label ?? raw;
    if (option) (codes as Record<DiagnosticField, string>)[answerKeys[index]!] = option.code;
    else warn({ sessionId, stage: "diagnostic_label", field: question.field, errorCode: "UNKNOWN_DIAGNOSTIC_VALUE" },
      "MANAGER_LEAD_CONTEXT_WARNING");
  }
  return { labels, codes };
}

function recommendedProgram(codes: Partial<DiagnosticAnswers>, recommendationText: string): string {
  try {
    const resolved = DiagnosticKnowledgeResolver.resolve(codes as DiagnosticAnswers);
    return PROGRAM_NAMES[diagnosticProgram(DiagnosticKnowledgeResolver.buildFactsPacket(resolved))];
  } catch {
    return Object.values(PROGRAM_NAMES).find(name => recommendationText.includes(name)) ?? "Не определено";
  }
}

function summaryText(value: unknown): string {
  const summary = value && typeof value === "object" && !Array.isArray(value)
    ? (value as { summary?: unknown }).summary : undefined;
  if (typeof summary !== "string" || !summary.trim() || summary.trim().length > 1000) throw new Error("AI_INVALID_RESULT");
  return summary.trim();
}

// Mentioning a course in a comparison is not a recommendation or a selection.
function consultationSummary(turns: ManagerLeadContext["transcript"]): string {
  if (!turns.length) return "Обращение без переписки.";
  const normalize = (text: string) => text.toLowerCase().replaceAll("ё", "е").replace(/\s+/g, " ").trim();
  const messages = turns.map(turn => normalize(turn.text));
  const names = [PROGRAM_NAMES.construction_expertise, PROGRAM_NAMES.apartment_acceptance,
    PROGRAM_NAMES.house_acceptance, PROGRAM_NAMES.house_control];
  const mentioned = names.filter(name => messages.some(message => message.includes(normalize(name))));
  const lines = mentioned.length ? [`Обсуждали ${mentioned.map(name => `«${name}»`).join(", ")}.`] : [];
  const client = turns.filter(turn => turn.role === "user").map(turn => turn.text.trim()).filter(Boolean);
  const quote = (text: string) => {
    const chars = Array.from(text.replace(/\s+/g, " "));
    return chars.length > 180 ? chars.slice(0, 179).join("") + "…" : chars.join("");
  };
  if (client.length > 1) {
    lines.push(`Первое сообщение клиента: ${quote(client[0]!)}`, `Последнее сообщение клиента: ${quote(client.at(-1)!)}`);
  }
  return lines.join("\n");
}

export async function buildManagerLeadContext(sessionId: string,
  dependencies: ManagerLeadDependencies = defaultDependencies): Promise<ManagerLeadContext> {
  const loaded = await dependencies.load(sessionId);
  if (!loaded) throw new ManagerLeadContextError("SESSION_NOT_FOUND");
  const rows = [...loaded.dialogue].sort((left, right) => left.messageOrder - right.messageOrder);
  const recommendation = rows.find(row => row.stage === "recommendation" && row.messageType === "recommendation");
  const freeDialogue = !rows.some(row => row.stage === "diagnostic");
  const consultationTranscript = rows.filter(row => row.stage === "consultation" &&
      ((row.messageType === "user_question" && row.speaker === "user") ||
       (row.messageType === "artem_answer" && row.speaker === "artem")))
    .map(row => ({ role: row.speaker === "user" ? "user" as const : "assistant" as const, text: row.text }));
  const common = { sessionId, knowledgeBaseVersion: SOURCE_VERSION,
    createdAt: (loaded.session.createdAt ?? recommendation?.createdAt ?? new Date(0)).toISOString(),
    ...sourceAttribution(loaded.session), ...internalAttribution(loaded.managerClick) };
  if (freeDialogue) {
    return { ...common, diagnostic: null, recommendedProgram: "", recommendationText: "",
      transcript: consultationTranscript, dialogSummary: consultationSummary(consultationTranscript),
      summarySource: "transcript" };
  }
  if (!recommendation?.text.trim()) throw new ManagerLeadContextError("RECOMMENDATION_NOT_READY");
  const recommendationText = recommendation.text;
  const diagnostic = diagnosticData(rows, sessionId, dependencies.warn);
  const transcript = rows.filter(row =>
    (row.speaker === "user" || row.speaker === "artem") &&
    (row.stage === "diagnostic" || row.stage === "recommendation" || row.stage === "consultation"))
    .map(row => ({ role: row.speaker === "user" ? "user" as const : "assistant" as const, text: row.text }));
  const program = recommendedProgram(diagnostic.codes, recommendationText);
  const fallback =
    `Рекомендована программа: ${program}. Пользователь прошёл диагностику и задал ${consultationTranscript.filter(row => row.role === "user").length} дополнительных вопросов после рекомендации. Полный диалог приложен.`;
  let dialogSummary = fallback;
  let summarySource: "ai" | "fallback" = "fallback";
  try {
    dialogSummary = summaryText(await dependencies.summarize(MANAGER_LEAD_SUMMARY_PROMPT, {
      diagnostic: diagnostic.labels, recommendedProgram: program,
      recommendationText, transcript: consultationTranscript,
    }));
    summarySource = "ai";
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const errorCode = /^[A-Z][A-Z0-9_]+$/.test(message) ? message : "AI_SUMMARY_FAILED";
    dependencies.warn({ sessionId, stage: "summary", errorCode },
      "MANAGER_LEAD_SUMMARY_FALLBACK");
  }
  return { ...common, recommendedProgram: program, recommendationText,
    diagnostic: diagnostic.labels, dialogSummary, transcript, summarySource };
}
