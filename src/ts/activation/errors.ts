/** `e.message`, or the value itself: what the log and the toasts show for anything thrown. */
export function messageOf(e: unknown): string {
  const m = e && typeof e === 'object' ? (e as { readonly message?: unknown }).message : undefined;
  return String(m || e);
}

/** `e.stack`, or the value itself. */
export function stackOf(e: unknown): string {
  const s = e && typeof e === 'object' ? (e as { readonly stack?: unknown }).stack : undefined;
  return String(s || e);
}

/** `e.code` of a Node or file-system error. */
export function codeOf(e: unknown): unknown {
  return e && typeof e === 'object' ? (e as { readonly code?: unknown }).code : undefined;
}
