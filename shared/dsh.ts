export type DshQuestion = {
  id: string;
  question: string;
  detail?: string;
  options: { label: string; description?: string }[];
  multiSelect: boolean;
  allowCustom: boolean;
};

export type DshPrompt = { id: string } & (
  { kind: 'approval'; tool: string; detail: string } |
  { kind: 'question'; questions: DshQuestion[] }
);

export type DshAnswer = { approved: boolean } | { cancelled: true } |
  { answers: { id: string; selected: string[]; custom?: string }[] };
