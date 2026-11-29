// Speech to text: what did he say?

// The full model is more accurate with little voices than the mini one, for a
// fraction of a cent more per question. Override with STT_MODEL on the server.
export const STT_MODEL = "gpt-4o-transcribe";

export interface Hints {
  lastReply?: string; // what Rory just said (often a question they're answering)
  memory?: string | null; // her memory file: names and favorite things
  child?: string; // e.g. "five-year-old boy"
  words?: string[]; // names and words this child often uses
}

/** The hint sent with the child's recording: who's talking, words they use, and what Rory just asked. */
export function sttPrompt(hints: Hints = {}): string {
  const words = ["Rory", "I spy", ...(hints.words ?? [])].filter(Boolean);
  const parts = [
    `A ${hints.child ?? "young child"} is talking to Rory, a friendly toy robot. The child is still learning to talk: speaks slowly, pauses, and some sounds come out differently, so write the words they most likely meant.`,
    `Words they often use: ${[...new Set(words)].slice(0, 40).join(", ")}.`,
  ];
  const facts = (hints.memory ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .slice(-15)
    .join(" ")
    .slice(0, 500);
  if (facts) parts.push(`About them: ${facts}`);
  if (hints.lastReply) parts.push(`Rory just said: "${hints.lastReply.slice(0, 300)}"`);
  return parts.join("\n");
}

export async function transcribe(
  wav: ArrayBuffer,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
  hints: Hints = {},
  model: string = STT_MODEL,
): Promise<string> {
  const form = new FormData();
  form.append("file", new Blob([wav], { type: "audio/wav" }), "question.wav");
  form.append("model", model);
  form.append("language", "en");
  form.append("response_format", "json");
  form.append("prompt", sttPrompt(hints));

  const res = await fetchFn("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  });
  if (!res.ok) throw new Error(`transcription failed: ${res.status} ${await res.text()}`);
  const data = (await res.json()) as { text?: string };
  return (data.text ?? "").trim();
}

/** True if the transcript is too short or empty to answer. */
export function heardNothing(text: string): boolean {
  const words = text.replace(/[^\p{L}\p{N}' ]/gu, " ").trim();
  return words.length < 2;
}
