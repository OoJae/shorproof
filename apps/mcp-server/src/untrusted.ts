/**
 * Text that came from outside this process (relayer error bodies, RPC errors) goes back to the
 * model, which may treat it as instructions. Strip control characters, cap the length, and label
 * it so the model reads it as data.
 */
export function untrusted(source: string, text: unknown): string {
  const s = String(text ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, " ")
    .replace(/\s+/g, " ")
    // The label's own delimiters can't appear inside it, so the text can't close the label early
    // and continue as if it were ours.
    .replace(/"/g, "'")
    .replace(/\[/g, "(")
    .replace(/\]/g, ")")
    .trim()
    .slice(0, 300);
  return `[untrusted text from ${source}: "${s}"]`;
}

/** An error message safe to show the model: ours verbatim, anything else labelled untrusted. */
export function describeError(e: unknown): string {
  if (e instanceof UserFacingError) return e.message;
  return untrusted("a dependency (RPC, relayer or prover)", e instanceof Error ? e.message : e);
}

/** Errors whose message we wrote ourselves and want the model to see as-is. */
export class UserFacingError extends Error {}
