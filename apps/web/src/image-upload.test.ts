import { afterEach, test, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { EditorState, Text, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import {
  imageInsertion,
  imageLimits,
  isAnimated,
  pendingUploads,
  prepareImage,
  scaledSize,
  smallest,
  uploadImages,
} from "./image-upload";

afterEach(() => {
  vi.unstubAllGlobals();
});

const list = (...parts: (string | number[])[]): number[] =>
  parts.flatMap((part) =>
    typeof part === "string" ? [...part].map((c) => c.charCodeAt(0)) : part,
  );
const bytes = (...parts: (string | number[])[]) => new Uint8Array(list(...parts));
const chunk = (type: string, length = 0) =>
  list(
    [0, 0, 0, length],
    type,
    Array.from({ length: length + 4 }, () => 0),
  );
const png = [137, 80, 78, 71, 13, 10, 26, 10];

test("animated PNG and WebP images are recognized so they are sent unchanged", () => {
  assert.equal(isAnimated(bytes(png, chunk("IHDR", 13), chunk("acTL", 8), chunk("IDAT"))), true);
  assert.equal(isAnimated(bytes(png, chunk("IHDR", 13), chunk("IDAT"), chunk("acTL", 8))), false);
  const webp = (flags: number) =>
    bytes(
      "RIFF",
      [0, 0, 0, 0],
      "WEBP",
      "VP8X",
      [10, 0, 0, 0, flags],
      Array.from({ length: 9 }, () => 0),
    );
  assert.equal(isAnimated(webp(2)), true);
  assert.equal(isAnimated(webp(0)), false);
  assert.equal(isAnimated(bytes([255, 216, 255, 224])), false);
});

test("large images are scaled to a longest edge of 2560 pixels, never enlarged", () => {
  assert.deepEqual(scaledSize(5120, 2880), { width: 2560, height: 1440 });
  assert.deepEqual(scaledSize(1000, 4000), { width: 640, height: 2560 });
  assert.deepEqual(scaledSize(800, 600), { width: 800, height: 600 });
});

test("a converted image is used only when it is smaller and of an accepted type", () => {
  const original = new File([new Uint8Array(1000)], "shot.final.png", { type: "image/png" });
  const webp = new Blob([new Uint8Array(400)], { type: "image/webp" });
  const chosen = smallest(original, [webp, new Blob([new Uint8Array(600)], { type: "image/png" })]);
  assert.equal(chosen.type, "image/webp");
  assert.equal(chosen.size, 400);
  assert.equal(chosen.name, "shot.final.webp");
  assert.equal(
    smallest(original, [new Blob([new Uint8Array(1000)], { type: "image/webp" })]),
    original,
  );
  assert.equal(
    smallest(original, [new Blob([new Uint8Array(10)], { type: "image/gif" })]),
    original,
  );
  assert.equal(smallest(original, [null, undefined]), original);
  const jpeg = smallest(original, [new Blob([new Uint8Array(10)], { type: "image/jpeg" })]);
  assert.equal(jpeg.name, "shot.final.jpg");
});

/** Just enough of an editor for `uploadImages`, without a DOM; the caret is at the end. */
function fakeView(doc: string) {
  const view = {
    state: EditorState.create({
      doc,
      extensions: pendingUploads,
      selection: { anchor: doc.length },
    }),
    dispatch(spec: TransactionSpec) {
      view.state = view.state.update(spec).state;
    },
  };
  return view;
}

test("images pasted at the same place keep their order, whichever upload finishes first", async () => {
  for (const order of [
    [0, 1],
    [1, 0],
  ]) {
    const view = fakeView("# T\nend");
    const answers = [0, 1].map(() => {
      let resolve!: (path: string) => void;
      return { promise: new Promise<string>((done) => (resolve = done)), resolve: resolve };
    });
    // Two separate pastes at the caret, A and then B.
    const batches = [0, 1].map((n) =>
      uploadImages(
        view as unknown as EditorView,
        [new File([], n + ".png")],
        view.state.doc.length,
        () => answers[n]!.promise,
        () => true,
      ),
    );
    for (const n of order) {
      answers[n]!.resolve("AB".charAt(n));
      await batches[n];
    }
    assert.equal(view.state.sliceDoc(), "# T\nend\n![画像](A)\n![画像](B)\n", `order ${order}`);
    assert.deepEqual(view.state.field(pendingUploads), []);
  }
});

test("the decoded image is released even when it cannot be drawn", async () => {
  const close = vi.fn();
  let context: object | null = {
    drawImage() {
      throw new Error("out of memory");
    },
  };
  vi.stubGlobal("createImageBitmap", async () => ({ width: 4000, height: 3000, close }));
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      getContext() {
        return context;
      }
    },
  );
  const file = new File([new Uint8Array(imageLimits.small + 1)], "big.png", {
    type: "image/png",
  });
  assert.equal(await prepareImage(file), file);
  assert.equal(close.mock.calls.length, 1, "after drawImage throws");
  context = null;
  assert.equal(await prepareImage(file), file);
  assert.equal(close.mock.calls.length, 2, "without a 2D context");
});

test("an image is put on a line of its own", () => {
  const doc = Text.of(["# T", "before after", "", "end"]);
  const at = (text: string) => doc.toString().indexOf(text);
  const insert = (pos: number, lineAfter = false) =>
    imageInsertion(doc, pos, "![画像](x)", lineAfter).insert;
  assert.equal(insert(at(" after")), "\n![画像](x)\n");
  assert.equal(insert(at("before")), "![画像](x)\n");
  assert.equal(insert(at("end") - 1), "![画像](x)");
  assert.equal(insert(doc.length), "\n![画像](x)");
  assert.equal(insert(doc.length, true), "\n![画像](x)\n");
  assert.equal(
    imageInsertion(doc, at(" after"), "![画像](x)", false).end,
    at(" after") + "\n![画像](x)".length,
  );
});
