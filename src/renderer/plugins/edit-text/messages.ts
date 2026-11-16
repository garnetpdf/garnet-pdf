/**
 * What went wrong, as the engine put it for the user: without "Error:" in front of it, and without the notes
 * of the PDF library that the engine adds in brackets after its sentence. Anything that is not a sentence
 * written for the user (the program talking to itself) is not shown as it stands.
 */
export function plainMessage(error: unknown): string {
  let message = (error instanceof Error ? error.message : String(error)).trim();
  const notes = message.indexOf('. (');
  if (notes >= 0 && message.endsWith(')')) message = message.slice(0, notes + 1);
  return /^[A-Z][^]*[.!?]$/.test(message) && !/\b(?:Error|undefined|null|NaN)\b/.test(message)
    ? message
    : 'Something went wrong inside the program.';
}
