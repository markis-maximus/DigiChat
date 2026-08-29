/**
 * The mirror the overlay keeps of what it believes is on screen, and the rules
 * for when an authoritative snapshot is allowed to rebuild the cast.
 *
 * Split out of net.ts deliberately: it is the only part of reconciliation with
 * non-obvious rules, and being free of SignalR and Phaser means
 * tools/test-reconcile.mjs can drive this exact source rather than a
 * transcription of it. Two of the rules below were review findings, and a
 * transcription is what let one of them ship.
 *
 * The rules, all three load-bearing:
 *
 * 1. A snapshot whose signature matches the mirror needs no rebuild.
 * 2. The mirror advances only once a render has SUCCEEDED. Recording a state
 *    the scene failed to draw makes every later snapshot compare equal, so
 *    reconciliation sees nothing to repair and a wrong canvas stays wrong
 *    until the streamer reloads.
 * 3. Because of (2) the mirror is deliberately stale while a rebuild is in
 *    flight, so a second byte-identical snapshot arriving in that window would
 *    compare against the stale mirror and queue a *second* full teardown. A
 *    reconnect flap delivers exactly that. `pendingSignature` coalesces it.
 */
export interface ReconcilerHooks<TState> {
  /** Stable string identifying everything that affects what is rendered. */
  signature: (state: TState) => string;
  /** Rebuild the scene. Resolves when it has actually rendered. */
  render: (state: TState) => Promise<void>;
  onRebuildScheduled?: (reason: string) => void;
  onRenderFailed?: (reason: string, err: unknown) => void;
  onLiveEventFailed?: (what: string, err: unknown) => void;
}

export interface Reconciler<TState> {
  /** Take an authoritative snapshot; rebuild only if rules 1 and 3 allow. */
  accept: (state: TState, reason: string) => void;
  /** Advance the mirror after a live event renders, without a rebuild. */
  applyLive: (
    advance: (from: TState) => TState,
    rendered: Promise<void>,
    what: string,
  ) => void;
  /** The mirror, for assertions. Null until a first snapshot has rendered. */
  known: () => TState | null;
  /** Signature of an in-flight rebuild, or null. For assertions. */
  pending: () => string | null;
}

export function createReconciler<TState>(
  hooks: ReconcilerHooks<TState>,
): Reconciler<TState> {
  let knownState: TState | null = null;
  let pendingSignature: string | null = null;

  const accept = (state: TState, reason: string): void => {
    const signature = hooks.signature(state);
    const changed =
      knownState === null || hooks.signature(knownState) !== signature;
    if (!changed) {
      knownState = state;
      return;
    }

    // Rule 3. Already rebuilding this exact state; do not queue it twice.
    if (pendingSignature === signature) return;
    pendingSignature = signature;

    hooks.onRebuildScheduled?.(reason);
    void hooks.render(state).then(
      () => {
        knownState = state;
        // Only ever clear our own marker: a later, genuinely different snapshot
        // may have replaced it while this one was rendering.
        if (pendingSignature === signature) pendingSignature = null;
      },
      (err: unknown) => {
        // Rule 2: leave the mirror behind. Clear the marker though, or the
        // retry this failure implies could never be scheduled.
        if (pendingSignature === signature) pendingSignature = null;
        hooks.onRenderFailed?.(reason, err);
      },
    );
  };

  const applyLive = (
    advance: (from: TState) => TState,
    rendered: Promise<void>,
    what: string,
  ): void => {
    void rendered.then(
      () => {
        // Applied to whatever the mirror holds NOW, not to a copy captured when
        // the event arrived. Capturing at arrival means a second event whose
        // render finishes first is silently discarded by the first event's
        // stale snapshot, and the mirror then disagrees with the server —
        // which costs a full resync, i.e. the whole cast visibly teleporting.
        if (knownState) knownState = advance(knownState);
      },
      (err: unknown) => hooks.onLiveEventFailed?.(what, err),
    );
  };

  return {
    accept,
    applyLive,
    known: () => knownState,
    pending: () => pendingSignature,
  };
}
