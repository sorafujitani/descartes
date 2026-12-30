import { uuid, type Document } from "@descartes/shared";

/** A saved version used to detect that a local draft is based on an older note. */
export type DraftBase = Pick<Document, "id" | "title" | "sha"> & { pinned?: true };
export type LocalDraft = {
  key: string;
  markdown: string;
  updatedAt: number;
  base?: DraftBase;
  folder?: string;
};

const storageKey = "noteDrafts";
const validId = new RegExp("^" + uuid + "$");
const validSha = /^[0-9a-f]{40}$/;
const MAX_DRAFTS = 24;
const MAX_MARKDOWN = 256 * 1024;
const MAX_TOTAL = 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
function isBase(value: unknown): value is DraftBase {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    validId.test(value.id) &&
    typeof value.title === "string" &&
    typeof value.sha === "string" &&
    validSha.test(value.sha) &&
    (value.pinned === undefined || value.pinned === true)
  );
}
function isDraft(value: unknown): value is LocalDraft {
  return (
    isRecord(value) &&
    typeof value.key === "string" &&
    value.key.length > 0 &&
    typeof value.markdown === "string" &&
    value.markdown.length <= MAX_MARKDOWN &&
    typeof value.updatedAt === "number" &&
    Number.isSafeInteger(value.updatedAt) &&
    value.updatedAt > 0 &&
    (value.folder === undefined ||
      (typeof value.folder === "string" && validId.test(value.folder))) &&
    (value.base === undefined || isBase(value.base))
  );
}
function readDrafts(): LocalDraft[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    return value.filter((entry: unknown): entry is LocalDraft => {
      if (!isDraft(entry) || seen.has(entry.key)) return false;
      seen.add(entry.key);
      return true;
    });
  } catch {
    return [];
  }
}
function writeDrafts(drafts: LocalDraft[]) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(drafts));
    return true;
  } catch {
    return false;
  }
}
function newId() {
  try {
    const id = globalThis.crypto?.randomUUID?.();
    if (id) return id;
  } catch {
    // Some private browsing contexts expose crypto but reject randomUUID.
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
// sessionStorage is copied when a tab is duplicated. Use a distinct owner for each page.
const owner = newId();

export function draftKeyForNote(id: string) {
  return `note:${owner}:${id}:${newId()}`;
}
export function newDraftKey() {
  return `new:${owner}:${newId()}`;
}

function baseOf(doc: Document): DraftBase {
  return {
    id: doc.id,
    title: doc.title,
    sha: doc.sha,
    ...(doc.pinned ? { pinned: true } : {}),
  };
}

/** Stores the latest text without ever replacing a server note. */
export function saveDraft(key: string, markdown: string, base?: Document, folder?: string) {
  if (!key || markdown.length > MAX_MARKDOWN) return;
  const next: LocalDraft = {
    key,
    markdown,
    updatedAt: Date.now(),
    ...(base ? { base: baseOf(base) } : folder ? { folder } : {}),
  };
  const others = readDrafts().filter((draft) => draft.key !== key);
  const drafts = [next, ...others].slice(0, MAX_DRAFTS);
  while (drafts.length > 1 && JSON.stringify(drafts).length > MAX_TOTAL) drafts.pop();
  if (JSON.stringify(drafts).length > MAX_TOTAL) return;
  return writeDrafts(drafts);
}

export function clearDraft(key: string) {
  const drafts = readDrafts();
  if (!drafts.some((draft) => draft.key === key)) return;
  writeDrafts(drafts.filter((draft) => draft.key !== key));
}

/** Drafts for the same note may come from another tab; the caller must choose before using one. */
export function draftsForNote(id: string) {
  return readDrafts()
    .filter((draft) => draft.base?.id === id)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** New-note drafts have no server identity and are never assigned to a note automatically. */
export function newDrafts() {
  return readDrafts()
    .filter((draft) => draft.base === undefined)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}
