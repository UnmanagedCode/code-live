// The pinned Gemini Live model catalog and each model's setup requirements.
// thinkingLevel: required generationConfig.thinkingConfig.thinkingLevel.
// toolBehavior: required `behavior` on every function declaration.
// hint: a caveat shown next to the label in the model picker.
export const MODELS = [
  { id: 'gemini-4-live', label: 'Gemini 4 Live' },
  { id: 'gemini-3.8-live', label: 'Gemini 3.8 Live' },
  { id: 'gemini-3.8-live-extended-thinking', label: 'Gemini 3.8 Live Extended Thinking', thinkingLevel: 'low', toolBehavior: 'NON_BLOCKING', hint: 'tool calls usually fail' },
  { id: 'gemini-3.1-flash-live-preview', label: 'Gemini 3.1 Flash Live Preview' },
];

export function getModel(id) {
  return MODELS.find((m) => m.id === id);
}

// The free-tier text model that summarizes a conversation when a Live session
// cannot be resumed (src/gemini.js `summarize`).
export const SUMMARY_MODEL = 'gemini-3.5-flash-lite';
