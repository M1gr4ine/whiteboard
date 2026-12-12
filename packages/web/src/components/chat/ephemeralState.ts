export interface DecisionDraft { selectedIds: string[]; freeform: string }
const decisions = new Map<string, DecisionDraft>();
const edits = new Map<string, string>();
export const getDecisionDraft = (key: string) => decisions.get(key);
export const setDecisionDraft = (key: string, draft: DecisionDraft) => { decisions.set(key, draft); };
export const clearDecisionDraft = (key: string) => { decisions.delete(key); };
export const getEditDraft = (key: string) => edits.get(key);
export const setEditDraftValue = (key: string, value: string) => { edits.set(key, value); };
export const clearEditDraft = (key: string) => { edits.delete(key); };
