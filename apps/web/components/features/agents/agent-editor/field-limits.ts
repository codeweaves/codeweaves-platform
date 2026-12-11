import { BUBBLE_TEXT_MAX_LENGTH, updateAgentSchema } from "@repo/validation";

const nameSchema = updateAgentSchema.shape.name.unwrap();

export const AGENT_NAME_MIN = nameSchema.minLength!;
export const AGENT_NAME_MAX = nameSchema.maxLength!;
export const GREETING_MAX = updateAgentSchema.shape.welcomeMessage
  .unwrap()
  .unwrap().maxLength!;
export const BUBBLE_TEXT_MAX = BUBBLE_TEXT_MAX_LENGTH;

export function agentNameError(name: string): string | null {
  if (name.trim().length === 0) return "Agent name cannot be empty";
  if (name.length > AGENT_NAME_MAX)
    return `Agent name must be ${AGENT_NAME_MAX} characters or fewer`;
  if (name.trim().length < AGENT_NAME_MIN)
    return `Agent name must be at least ${AGENT_NAME_MIN} characters`;
  return null;
}
