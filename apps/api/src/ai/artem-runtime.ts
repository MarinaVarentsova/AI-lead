import { DiagnosticKnowledgeResolver, type DiagnosticAnswers, type EducationStatus } from "@workspace/domain/diagnostic";
import { ConsultantKnowledgeResolver, classifyProfessionalIntent, type FaqEntry } from "@workspace/domain/consultant";
import { ConsultantChatService, guardInternalKnowledgeDisclosure, isExplicitSourceLinkRequest } from "./consultant-chat.service";
import { DiagnosticResultService } from "./diagnostic-result.service";
import { YandexAIProvider } from "./yandex-provider";
import { applyConsultantFunnel, type ConsultantExchange } from "./consultant-funnel";
import { diagnosticProgram, currentProgram, contactRefused } from "./artem-policy";
import { loadArtemFaq, loadArtemKnowledge } from "./artem-knowledge";
import { redactConsultantQuestion } from "./consultant-chat.prompt";
import { YandexProfessionalWebResearchService, type ProfessionalWebResearchService } from "./professional-web-research";
export { loadArtemFaq, loadArtemKnowledge } from "./artem-knowledge";
export const followUpCount = (history: ConsultantExchange[]) => history.filter((row) => row.role === "user").length;

function reportedEducation(question: string, history: ConsultantExchange[], initial?: string): EducationStatus | undefined {
  let status: EducationStatus | undefined;
  for (const message of [...history.filter(row => row.role === "user").map(row => row.message), question]) {
    const text = message.toLowerCase().replace(/ё/g, "е");
    const qualification = /(?:^|[.!?,]\s*|\sя\s+)(?:я\s+)?(?:закончил[аи]?|окончил[аи]?|получил[аи]? диплом)\s+([а-я]+)/.exec(text)?.[1]
      ?? /(?:у меня (?:есть )?диплом|мой диплом)\s+([а-я]+)/.exec(text)?.[1] ?? "";
    if (/^(?:колледж|техникум|училищ|спо)/.test(qualification) || /у меня (?:есть )?(?:спо|среднее профессиональное образование)/.test(text)) {
      status = "secondary_vocational";
    } else if (/^(?:вуз|университет|институт|высш)/.test(qualification) || /у меня (?:есть высшее|высшее образование)/.test(text)) {
      status = "higher";
    } else if (/(?:^|[,.!?]\s*|\sя\s+)(?:я\s+)?(?:сейчас\s+)?учусь\s+в\s+(?:колледже|техникуме|училище|вузе|университете|институте)/.test(text)) {
      if (!["secondary_vocational", "higher"].includes(status ?? initial ?? "")) status = "currently_studying";
    } else if (/у меня только (?:школа|(?:школьный )?аттестат)/.test(text)) {
      status = "no_higher_or_secondary_vocational";
    }
  }
  return status;
}

export function createArtemRuntime(markdown: string, provider = new YandexAIProvider(), faq: readonly FaqEntry[] = [],
  webResearch: ProfessionalWebResearchService = new YandexProfessionalWebResearchService()) {
  const resolver = new ConsultantKnowledgeResolver(markdown, faq);
  const consultant = new ConsultantChatService(resolver, provider, markdown, webResearch);
  return {
    markdown,
    faq,
    webResearch,
    provider,
    resolver,
    diagnostic: new DiagnosticResultService(provider),
    prepareDialogue(question: string, history: ConsultantExchange[]) {
      const educationStatus = reportedEducation(question, history);
      const input = consultant.prepare(question, { educationStatus, program: currentProgram("construction_expertise", question, history) });
      input.history = history;
      input.diagnosticContext += "\nСвободная консультация. Отвечай сначала на вопрос посетителя. Учитывай сведения из диалога, задай один уточняющий вопрос, только если без него нельзя точно ответить. Не предполагай образование, опыт и цель. По просьбе о подборе предложи одну основную программу и при необходимости одну альтернативу.";
      return input;
    },
    prepare(answers: DiagnosticAnswers, question: string, history: ConsultantExchange[] = []) {
      const effective = { ...answers, education_status: reportedEducation(question, history, answers.education_status) ?? answers.education_status };
      const diagnostic = DiagnosticKnowledgeResolver.resolve(effective);
      const diagnosticTrack = diagnosticProgram(DiagnosticKnowledgeResolver.buildFactsPacket(diagnostic));
      const currentProfessional = classifyProfessionalIntent(question);
      const previousProfessionalQuestion = isExplicitSourceLinkRequest(question)
        ? [...history].reverse().find(turn => turn.role === "user" && classifyProfessionalIntent(turn.message).intent)?.message
        : undefined;
      const contextualProfessional = previousProfessionalQuestion
        ? { ...classifyProfessionalIntent(previousProfessionalQuestion), professionalQuery: previousProfessionalQuestion }
        : currentProfessional;
      const program = contextualProfessional.professionalWebEligible ? diagnosticTrack :
        currentProgram(diagnosticTrack, question, history);
      const input = consultant.prepare(question, {
        currentArea: diagnostic.answers.currentArea.code,
        currentRole: diagnostic.answers.currentRole.code,
        educationStatus: diagnostic.answers.educationStatus.code,
        targetTasks: diagnostic.answers.targetTasks.code,
        recommendedTrack: diagnostic.recommendedTrackHint ?? "not_defined",
        program,
      });
      if (previousProfessionalQuestion) input.professional = {
        ...contextualProfessional,
        kbSufficient: input.professional?.kbSufficient ?? false,
      };
      // Only redacted history and education context reach the external provider.
      input.history = history;
      input.diagnosticContext += "\nСтатус образования: " + effective.education_status;
      return input;
    },
    async reply(facts: ReturnType<ConsultantChatService["prepare"]>, history: ConsultantExchange[]) {
      const count = followUpCount(history);
      const response = await consultant.generate({ ...facts, history });
      response.message = applyConsultantFunnel(response.message, facts.question, history, facts.diagnosticContext.includes("Приоритет — Стройэксперт"), response.fallbackReason === "INSUFFICIENT_KNOWLEDGE");
      // No automatic third-turn CTA: a refused contact remains refused.
      if (contactRefused(facts.question, history)) response.message = applyConsultantFunnel(response.message, facts.question, history, false, false);
      response.message = guardInternalKnowledgeDisclosure(response.message);
      return { ...response, questionsUsed: count + 1 };
    },
  };
}
export type ArtemRuntime = ReturnType<typeof createArtemRuntime>;
let cached: Promise<ArtemRuntime> | undefined;
export function getArtemRuntime(): Promise<ArtemRuntime> {
  if (!cached) {
    cached = Promise.all([loadArtemKnowledge(), loadArtemFaq()])
      .then(([markdown, faq]) => createArtemRuntime(markdown, new YandexAIProvider(), faq))
      .catch((error) => {
        cached = undefined;
        throw error;
      });
  }
  return cached;
}
