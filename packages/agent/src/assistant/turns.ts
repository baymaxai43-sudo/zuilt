/**
 * Running assistant turns, so the Stop button can cancel one on the server.
 *
 * A turn registers an AbortController under its conversation; `cancel` aborts it, which
 * aborts the in-flight AI request (the provider receives the signal) and stops further
 * tool calls. Closing the streaming connection aborts the turn the same way. The
 * registry lives in the API process: the backend runs as one service on Rumpty, so the
 * Stop request reaches the process running the turn. (With several instances, the
 * connection-close path still cancels; the explicit cancel route would need sticky
 * routing or a shared store — see docs/deferred.md.)
 */

interface RunningTurn {
  userId: string;
  controller: AbortController;
  startedAt: number;
}

export class TurnRegistry {
  readonly #turns = new Map<string, RunningTurn>();

  /** Register a turn; a turn already running in the conversation is replaced (and aborted). */
  start(conversationId: string, userId: string): AbortController {
    this.#turns.get(conversationId)?.controller.abort();
    const controller = new AbortController();
    this.#turns.set(conversationId, { userId, controller, startedAt: Date.now() });
    return controller;
  }

  /** Abort the member's running turn in this conversation. False when none is running. */
  cancel(conversationId: string, userId: string): boolean {
    const turn = this.#turns.get(conversationId);
    if (!turn || turn.userId !== userId) return false;
    turn.controller.abort();
    this.#turns.delete(conversationId);
    return true;
  }

  isRunning(conversationId: string): boolean {
    return this.#turns.has(conversationId);
  }

  end(conversationId: string, controller: AbortController): void {
    if (this.#turns.get(conversationId)?.controller === controller) {
      this.#turns.delete(conversationId);
    }
  }
}

/** The API process's registry. */
export const runningTurns = new TurnRegistry();
