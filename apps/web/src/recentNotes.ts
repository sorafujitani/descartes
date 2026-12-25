const recentKey = "recentNotes";
/** Notes opened most recently, newest first (ids only; titles come from the list). */
export function recentNotes(): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(recentKey) ?? "[]");
    return Array.isArray(value) ? value.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}
export function rememberNote(id: string) {
  try {
    localStorage.setItem(
      recentKey,
      JSON.stringify([id, ...recentNotes().filter((other) => other !== id)].slice(0, 12)),
    );
  } catch {
    /* Storage may be unavailable (private mode); recents are only a convenience. */
  }
}
/** A note deleted elsewhere is no longer offered as the note to reopen. */
export function forgetNote(id: string) {
  try {
    localStorage.setItem(recentKey, JSON.stringify(recentNotes().filter((other) => other !== id)));
  } catch {
    /* Storage may be unavailable (private mode); recents are only a convenience. */
  }
}
