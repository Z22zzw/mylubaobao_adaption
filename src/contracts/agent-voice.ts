export const agentVoiceLimits = {
  frameBytes: 3_200,
  maxSpeechLength: 256,
} as const;

export interface AgentVoiceUtterance {
  sequence: number;
  text: string;
}

export interface AgentVoiceState {
  sessionId: string;
  partial: string | null;
  finals: AgentVoiceUtterance[];
}
