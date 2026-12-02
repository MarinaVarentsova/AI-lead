import { DiagnosticKnowledgeResolver, type DiagnosticAnswers } from "@workspace/domain/diagnostic";
import { classifyProfessionalIntent } from "@workspace/domain/consultant";
import { ConsultantChatService, isExplicitSourceLinkRequest } from "./consultant-chat.service";
import { DiagnosticResultService } from "./diagnostic-result.service";
import { YandexAIProvider } from "./yandex-provider";
import type { ConsultantExchange } from "./consultant-funnel";
import { ARTEM_SOURCE, loadArtemKnowledge } from "./artem-knowledge";
import { redactConsultantQuestion } from "./consultant-chat.prompt";
import { YandexProfessionalWebResearchService, type ProfessionalWebResearchService } from "./professional-web-research";
export { loadArtemKnowledge } from "./artem-knowledge";
export const followUpCount = (history: ConsultantExchange[]) => history.filter((row) => row.role === "user").length;

export function createArtemRuntime(markdown: string, provider = new YandexAIProvider(),
  webResearch: ProfessionalWebResearchService = new YandexProfessionalWebResearchService()) {
  const consultant = new ConsultantChatService(provider, markdown, webResearch);
  function prepareDialogue(question: string, history: ConsultantExchange[], context = "В шапке консультации указано направление Стройэксперт. Посетитель может выбрать любое направление.") {
    const input = consultant.prepare(question, context);
    input.history = history;
    if (isExplicitSourceLinkRequest(question)) {
      const previous = [...history].reverse().find(row => row.role === "user");
      if (previous) {
        const topic = classifyProfessionalIntent(redactConsultantQuestion(previous.message));
        if (topic.professionalWebEligible) input.professional = { ...topic, kbSufficient: false };
      }
    }
    return input;
  }
  return {
    markdown, provider, webResearch, sourceVersion: ARTEM_SOURCE, prepareDialogue,
    diagnostic: new DiagnosticResultService(provider),
    prepare(answers: DiagnosticAnswers, question: string, history: ConsultantExchange[] = []) {
      const diagnostic = DiagnosticKnowledgeResolver.resolve(answers);
      return prepareDialogue(question, history, JSON.stringify(diagnostic.facts));
    },
    async reply(facts: ReturnType<typeof prepareDialogue>, history: ConsultantExchange[]) {
      const response = await consultant.generate({ ...facts, history });
      return { ...response, questionsUsed: followUpCount(history) + 1 };
    },
  };
}
export type ArtemRuntime = ReturnType<typeof createArtemRuntime>;
let cached: Promise<ArtemRuntime> | undefined;
export function getArtemRuntime(): Promise<ArtemRuntime> {
  cached ??= loadArtemKnowledge().then(markdown => createArtemRuntime(markdown)).catch(error => {
    cached = undefined;
    throw error;
  });
  return cached;
}
