interface ReplyToMetadata {
  questionId?: string;
  content?: string;
  desireId?: string;
  desireTitle?: string;
}

export interface PersonaChatPayloadInput {
  message: string;
  mode: string;
  sessionId: string;
  replyTo?: ReplyToMetadata;
}

export interface PersonaChatPayload {
  message: string;
  mode: string;
  sessionId: string;
  replyToQuestionId?: string;
  replyToDesireId?: string;
  replyToDesireTitle?: string;
  replyToContent?: string;
}

export interface ConversationStreamEvent<T = any> {
  type: string;
  data: T;
}

export interface ResponsePipelineRequestBody {
  message: string;
  cardType: string;
  cardData: Record<string, any>;
  sessionId: string;
  responseBufferId?: string;
}

export interface SelectedReplyRouteInput {
  cognitiveMode: string;
  cardType?: string | null;
  questionId?: string | null;
  desireId?: string | null;
  dialogueSource?: string | null;
  isAgencyMessage?: boolean;
}

export function buildPersonaChatPayload(input: PersonaChatPayloadInput): PersonaChatPayload {
  const payload: PersonaChatPayload = {
    message: input.message,
    mode: input.mode,
    sessionId: input.sessionId,
  };

  if (input.replyTo?.questionId) {
    payload.replyToQuestionId = input.replyTo.questionId;
  }

  if (input.replyTo?.desireId) {
    payload.replyToDesireId = input.replyTo.desireId;
    if (input.replyTo.desireTitle) {
      payload.replyToDesireTitle = input.replyTo.desireTitle;
    }
  }

  if (input.replyTo?.content) {
    payload.replyToContent = input.replyTo.content;
  }

  return payload;
}

export function parseConversationStreamEvent(raw: string): ConversationStreamEvent {
  return JSON.parse(raw) as ConversationStreamEvent;
}

export function buildResponsePipelineRequestBody(
  message: string,
  cardType: string,
  cardData: Record<string, any>,
  sessionId: string,
  responseBufferId?: string | null
): ResponsePipelineRequestBody {
  return {
    message: message.trim(),
    cardType,
    cardData,
    sessionId,
    responseBufferId: responseBufferId || undefined,
  };
}

const DESIRE_RESPONSE_CARD_TYPES: Readonly<Record<string, string>> = {
  desire_rejection: 'desire_rejection',
  desire_rejected: 'desire_rejection',
  plan_rejected: 'desire_rejection',
  clarifying_question: 'clarifying_questions',
  clarifying_questions: 'clarifying_questions',
  desire_plan: 'desire_plan',
  desire_plan_complete: 'desire_plan',
  plan_generated: 'desire_plan',
  approval_request: 'desire_plan',
  approval_requested: 'desire_plan',
};

export function responsePipelineCardTypeForReply(input: SelectedReplyRouteInput): string | null {
  if (input.questionId) return 'curiosity_response';

  const agencyReply = input.isAgencyMessage === true || input.dialogueSource === 'agency-system';
  if (!agencyReply || !input.desireId || !input.cardType) return null;
  return DESIRE_RESPONSE_CARD_TYPES[input.cardType] || null;
}
