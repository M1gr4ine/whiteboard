/** The board reader and automatic archive must agree about what counts as long. */
export function isLongBoardText(cleaned: string): boolean {
  return cleaned.length > 180 || cleaned.split('\n').length > 4 ||
    /(?:^|\n)\s*```|<details[\s>]/i.test(cleaned);
}

export function cleanHumanBriefText(body: string): string {
  return body
    .replace(/^\s*\[(done|approved|changes-requested|blocked)\]\s*/i, '')
    .trim();
}
