import { StateEffect, StateField, type Text } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { isolateHistory } from "@codemirror/commands";

/** The alt text of every image added from the editor (paste, drop or the attach button). */
export const imageAlt = "画像";
/** The server stores PNG, JPEG and WebP images of at most 4 MiB (apps/api/src/assets.ts). */
export const imageLimits = {
  bytes: 4 * 1024 * 1024,
  types: ["image/png", "image/jpeg", "image/webp"],
  /** Larger images are scaled down so that their longest edge fits. */
  edge: 2560,
  quality: 0.85,
  /** Smaller files are sent as they are: re-encoding saves little and may lose detail. */
  small: 128 * 1024,
};

/** Image files offered by a paste or a drop; the server checks the actual format. */
export function imageFiles(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];
  let files = [...(data.files ?? [])];
  // Some browsers list pasted images only as items.
  if (!files.length)
    files = [...(data.items ?? [])].flatMap((item) => {
      const file = item.kind === "file" ? item.getAsFile() : null;
      return file ? [file] : [];
    });
  return files.filter((file) => file.type.startsWith("image/"));
}

/** An animated PNG (acTL before the image data) or WebP (VP8X animation flag). */
export function isAnimated(bytes: Uint8Array) {
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes[0] === 0x89 && tag(1) === "PNG\r") {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let at = 8; at + 8 <= bytes.length; at += 12 + view.getUint32(at)) {
      const type = tag(at + 4);
      if (type === "acTL") return true;
      if (type === "IDAT") return false;
    }
    return false;
  }
  return (
    tag(0) === "RIFF" && tag(8) === "WEBP" && tag(12) === "VP8X" && ((bytes[20] ?? 0) & 2) !== 0
  );
}

/** The size an image is drawn at: its longest edge at most `edge`, never enlarged. */
export function scaledSize(width: number, height: number, edge = imageLimits.edge) {
  const scale = Math.min(1, edge / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** The smallest acceptable candidate if it is smaller than the original, else the original. */
export function smallest(original: File, candidates: (Blob | null | undefined)[]): File {
  let best: Blob | undefined;
  for (const candidate of candidates)
    if (
      candidate &&
      imageLimits.types.includes(candidate.type) &&
      candidate.size < (best ?? original).size
    )
      best = candidate;
  if (!best) return original;
  const extension = best.type === "image/jpeg" ? "jpg" : best.type.slice("image/".length);
  const name = original.name.replace(/\.[^./]*$/, "") || "image";
  return new File([best], name + "." + extension, { type: best.type });
}

type Canvas = OffscreenCanvas | HTMLCanvasElement;
function encode(canvas: Canvas, type: string, quality: number) {
  if ("convertToBlob" in canvas) return canvas.convertToBlob({ type, quality });
  return new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
}

/** `bitmap` drawn at its upload size, or undefined where the browser cannot draw it. */
function draw(bitmap: ImageBitmap): Canvas | undefined {
  const { width, height } = scaledSize(bitmap.width, bitmap.height);
  let canvas: Canvas;
  let context: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
  if (typeof OffscreenCanvas === "function") {
    canvas = new OffscreenCanvas(width, height);
    context = canvas.getContext("2d");
  } else {
    canvas = Object.assign(document.createElement("canvas"), { width, height });
    context = canvas.getContext("2d");
  }
  if (!context) return undefined;
  context.imageSmoothingQuality = "high";
  context.drawImage(bitmap, 0, 0, width, height);
  return canvas;
}

/**
 * Makes a large image fit for upload: scaled down to `imageLimits.edge` and re-encoded as WebP
 * (or, where the browser cannot encode WebP, in its own format), whichever file is smallest. The
 * original is kept when it is small or animated, when the browser cannot convert it, or when
 * converting does not make it smaller.
 */
export async function prepareImage(file: File): Promise<File> {
  if (file.size <= imageLimits.small || typeof createImageBitmap !== "function") return file;
  try {
    if (isAnimated(new Uint8Array(await file.slice(0, 64 * 1024).arrayBuffer()))) return file;
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    let canvas: Canvas | undefined;
    try {
      canvas = draw(bitmap);
    } finally {
      // The decoded pixels can take tens of megabytes; free them also when drawing fails.
      bitmap.close();
    }
    if (!canvas) return file;
    const webp = await encode(canvas, "image/webp", imageLimits.quality);
    const candidates = [webp];
    // Safari cannot encode WebP (it returns a PNG); scale down in the original format instead.
    if (webp?.type !== "image/webp" && imageLimits.types.includes(file.type))
      candidates.push(
        webp?.type === file.type ? webp : await encode(canvas, file.type, imageLimits.quality),
      );
    return smallest(file, candidates);
  } catch {
    return file;
  }
}

/** Where an upload's image will be inserted; mapped through every edit made meanwhile. */
type Pending = { id: number; pos: number };
const addPending = StateEffect.define<Pending>();
const movePending = StateEffect.define<Pending>();
const removePending = StateEffect.define<number>();

class UploadingImage extends WidgetType {
  eq(other: WidgetType) {
    return other instanceof UploadingImage;
  }
  toDOM() {
    const label = document.createElement("span");
    label.className = "cm-image-uploading";
    label.setAttribute("role", "status");
    label.textContent = "画像をアップロード中…";
    return label;
  }
}
// Before the caret: text typed at that place while uploading follows the image.
const uploading = Decoration.widget({ widget: new UploadingImage(), side: -1 });

/**
 * Uploads in progress. Their places are shown by a widget only: no placeholder text enters the
 * document, so a save made while uploading never contains one.
 */
export const pendingUploads = StateField.define<readonly Pending[]>({
  create: () => [],
  update(value, transaction) {
    let next = value;
    if (transaction.docChanged)
      next = next.map(({ id, pos }) => ({ id, pos: transaction.changes.mapPos(pos, -1) }));
    for (const effect of transaction.effects) {
      if (effect.is(addPending)) next = [...next, effect.value];
      else if (effect.is(movePending))
        next = next.map((item) => (item.id === effect.value.id ? effect.value : item));
      else if (effect.is(removePending)) next = next.filter((item) => item.id !== effect.value);
    }
    return next;
  },
  provide: (field) =>
    EditorView.decorations.from(field, (value) =>
      Decoration.set(
        value.map(({ pos }) => uploading.range(pos)),
        true,
      ),
    ),
});

/** The text that puts `markdown` on a line of its own at `pos`, and where the image ends. */
export function imageInsertion(doc: Text, pos: number, markdown: string, lineAfter: boolean) {
  const line = doc.lineAt(pos);
  const before = /\S/.test(doc.sliceString(line.from, pos)) ? "\n" : "";
  const after = lineAfter || /\S/.test(doc.sliceString(pos, line.to)) ? "\n" : "";
  return { insert: before + markdown + after, end: pos + before.length + markdown.length };
}

let uploads = 0;
/**
 * Uploads `files` one after another and inserts each image at `pos`, as that place moves with the
 * edits made while uploading. Typing stays possible throughout. Images added at the same place
 * keep the order in which their uploads started, whichever finishes first. A failed file is
 * skipped (`upload` reports its error); `alive` is false once the editor is gone.
 */
export async function uploadImages(
  view: EditorView,
  files: readonly File[],
  pos: number,
  upload: (file: File) => Promise<string>,
  alive: () => boolean,
) {
  const id = ++uploads;
  view.dispatch({ effects: addPending.of({ id, pos }) });
  try {
    for (const file of files) {
      let path: string;
      try {
        path = await upload(file);
      } catch {
        continue;
      }
      if (!alive()) return;
      const pending = view.state.field(pendingUploads);
      const at = pending.find((item) => item.id === id)?.pos;
      if (at === undefined) return;
      // Uploads started later at this place follow the image (earlier ones stay before it).
      const later = pending.filter((item) => item.pos === at && item.id > id);
      const { main } = view.state.selection;
      // A caret still at that place moves below the image, so the image shows at once.
      const atCaret = main.empty && main.head === at;
      const { insert, end } = imageInsertion(
        view.state.doc,
        at,
        "![" + imageAlt + "](" + path + ")",
        atCaret,
      );
      view.dispatch({
        changes: { from: at, insert },
        effects: [id, ...later.map((item) => item.id)].map((moved) =>
          movePending.of({ id: moved, pos: end }),
        ),
        selection: atCaret ? { anchor: at + insert.length } : undefined,
        scrollIntoView: atCaret,
        userEvent: "input.image",
        annotations: isolateHistory.of("full"),
      });
    }
  } finally {
    if (alive()) view.dispatch({ effects: removePending.of(id) });
  }
}
