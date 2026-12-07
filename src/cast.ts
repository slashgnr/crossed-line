// Speaker -> ElevenLabs voice string for ConversationRelay ("<voiceId>-<model>").
// Premade ElevenLabs voices; to be confirmed by ear on the first live call.
const CAST: Record<string, string> = {
  gus: "JBFqnCBsd6RMkjVDRZzb-v4",      // older British male, low and gravelly
  wren: "pFZP5JQG7iQjIQuC4Bku-v4",     // young British female, bright
  operator: "onwK4e9ZLuTAKqWW03F9-v4", // neutral narrator for line noise and safety messages
};

export function voiceFor(speaker: string): string {
  return CAST[speaker] ?? CAST.operator;
}
