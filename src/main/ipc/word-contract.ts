/** Renderer-facing contract for the Word export's file channels. */
export interface WordBridge {
  /**
   * Asks where to save the Word file. The place stays in the main process; the renderer gets a token for it and
   * the file's name. Null when the dialog was cancelled.
   */
  choose(request: { suggestedName: string }): Promise<{ token: string; name: string } | null>;
  /** Writes the Word file to the chosen place in one step, after checking that it is a whole Word file. */
  write(request: { token: string; bytes: ArrayBuffer }): Promise<{ name: string }>;
  /** Shows the written file in its folder. */
  reveal(request: { token: string }): Promise<void>;
}

export function createWordBridge(
  invoke: <T>(method: string, payload?: unknown) => Promise<T>,
): WordBridge {
  return {
    choose: (request) => invoke('word-choose', request),
    write: (request) => invoke('word-write', request),
    reveal: (request) => invoke('word-reveal', request),
  };
}
