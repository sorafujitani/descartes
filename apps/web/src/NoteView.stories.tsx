import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor, within } from "storybook/test";
import { EditorView } from "@codemirror/view";
import { NoteView } from "./NoteView";
import { prepareImage } from "./image-upload";
import { CARET_BLINKS } from "./editor-theme";
import { markdownFixture } from "../.storybook/fixtures";
import { expectReadableEditor } from "../.storybook/geometry";

const meta = {
  title: "Documents/NoteView",
  component: NoteView,
  args: { markdown: markdownFixture, onChange: fn() },
  render: function Editor(args) {
    const [markdown, setMarkdown] = useState(args.markdown);
    return (
      <NoteView
        {...args}
        markdown={markdown}
        onChange={(next, persist) => {
          args.onChange(next, persist);
          setMarkdown(next);
        }}
      />
    );
  },
  decorators: [
    (Story) => (
      <div style={{ maxWidth: "48rem", margin: "auto", padding: "1rem" }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof NoteView>;
export default meta;
type Story = StoryObj<typeof meta>;

export const IntegratedDocument: Story = {
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    const editor = await canvas.findByRole("textbox", { name: "Markdown本文" });
    await expect(canvas.getAllByRole("textbox")).toHaveLength(1);
    expectReadableEditor(canvasElement);
    await userEvent.click(editor);
    await userEvent.keyboard("{End}{Enter}自然に続けて書けます。");
    await expect(editor).toHaveTextContent("自然に続けて書けます。");
    expectReadableEditor(canvasElement);
  },
};

export const InteractiveChecklist: Story = {
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    const checkboxes = await canvas.findAllByRole("checkbox", { name: "チェックを切り替える" });
    await expect(checkboxes[0]).not.toBeChecked();
    await userEvent.click(checkboxes[0]!);
    await waitFor(() =>
      expect(canvas.getAllByRole("checkbox", { name: "チェックを切り替える" })[0]).toBeChecked(),
    );
    await expect(canvas.getAllByRole("textbox", { name: "Markdown本文" })).toHaveLength(1);
    expectReadableEditor(canvasElement);
  },
};

/** The same todo commands as the Mac app: "[]" while typing and ⌘Return on any line. */
export const TodoCreation: Story = {
  args: { markdown: "# T" },
  play: async ({ canvasElement, userEvent, args }) => {
    const canvas = within(canvasElement);
    const editor = await canvas.findByRole("textbox", { name: "Markdown本文" });
    const mod = /Mac/.test(navigator.platform) ? "Meta" : "Control";
    const checkboxes = () => canvas.queryAllByRole("checkbox", { name: "チェックを切り替える" });
    await userEvent.click(editor);
    await userEvent.keyboard(`{${mod}>}{End}{/${mod}}{Enter}- [[] 牛乳{Enter}卵`);
    await waitFor(() => expect(checkboxes()).toHaveLength(2));
    await expect(args.onChange).toHaveBeenLastCalledWith("# T\n- [ ] 牛乳\n- [ ] 卵", false);
    // An empty todo ends the list; ⌘Return makes the new paragraph a todo again.
    await userEvent.keyboard(`{Enter}{Enter}パン{${mod}>}{Enter}{/${mod}}`);
    await waitFor(() => expect(checkboxes()).toHaveLength(3));
    await expect(args.onChange).toHaveBeenLastCalledWith(
      "# T\n- [ ] 牛乳\n- [ ] 卵\n- [ ] パン",
      false,
    );
    // ⌘Return again checks it and saves like a checkbox click.
    await userEvent.keyboard(`{${mod}>}{Enter}{/${mod}}`);
    await waitFor(() => expect(checkboxes()[2]).toBeChecked());
    await expect(args.onChange).toHaveBeenLastCalledWith(
      "# T\n- [ ] 牛乳\n- [ ] 卵\n- [x] パン",
      true,
    );
    expectReadableEditor(canvasElement);
  },
};

export const BulletDots: Story = {
  args: { markdown: "# T\n- 箇条書き\n  * ネスト\n- [ ] ToDo\n1. 番号" },
  play: async ({ canvasElement, userEvent, args }) => {
    const canvas = within(canvasElement);
    const editor = await canvas.findByRole("textbox", { name: "Markdown本文" });
    // Bullets show dots (like the Mac app); tasks show checkboxes and numbers stay visible.
    await waitFor(() => expect(canvasElement.querySelectorAll(".cm-bullet")).toHaveLength(2));
    await expect(editor).not.toHaveTextContent(/^-|\n-/);
    await expect(editor).toHaveTextContent("1. 番号");
    const mod = /Mac/.test(navigator.platform) ? "Meta" : "Control";
    // ⌘Return on a bullet keeps its marker and adds the checkbox.
    await userEvent.click(editor);
    await userEvent.keyboard(`{${mod}>}{Home}{/${mod}}{ArrowDown}{End}{${mod}>}{Enter}{/${mod}}`);
    await expect(args.onChange).toHaveBeenLastCalledWith(
      "# T\n- [ ] 箇条書き\n  * ネスト\n- [ ] ToDo\n1. 番号",
      false,
    );
    await waitFor(() => expect(canvasElement.querySelectorAll(".cm-bullet")).toHaveLength(1));
  },
};

export const NaturalListEditing: Story = {
  args: { markdown: "# List" },
  play: async ({ canvasElement, userEvent, args }) => {
    const canvas = within(canvasElement);
    const editor = await canvas.findByRole("textbox", { name: "Markdown本文" });
    const mod = /Mac/.test(navigator.platform) ? "Meta" : "Control";
    await userEvent.click(editor);
    await userEvent.keyboard(`{${mod}>}a{/${mod}}# List{Enter}{Enter}- [[ ] first{Enter}second`);
    await waitFor(() =>
      expect(canvas.getAllByRole("checkbox", { name: "チェックを切り替える" })).toHaveLength(2),
    );
    await expect(args.onChange).toHaveBeenLastCalledWith(
      "# List\n\n- [ ] first\n- [ ] second",
      false,
    );
    await userEvent.keyboard("{Enter}{Enter}paragraph");
    await expect(canvas.getAllByRole("checkbox", { name: "チェックを切り替える" })).toHaveLength(2);
    await expect(args.onChange).toHaveBeenLastCalledWith(
      expect.stringMatching(/\nparagraph$/),
      false,
    );
    await expect(canvas.queryByRole("textbox", { name: "項目を追加" })).not.toBeInTheDocument();
    expectReadableEditor(canvasElement);
  },
};

export const CaretStopsBlinking: Story = {
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    const editor = await canvas.findByRole("textbox", { name: "Markdown本文" });
    await userEvent.click(editor);
    const layer = canvasElement.querySelector<HTMLElement>(".cm-cursorLayer")!;
    // A finite blink: an endless one keeps repainting (and the Mac app's GPU process busy).
    await waitFor(() =>
      expect(getComputedStyle(layer).animationIterationCount).toBe(String(CARET_BLINKS)),
    );
    const blink = () =>
      layer.getAnimations().find((animation) => animation instanceof CSSAnimation);
    await waitFor(() => expect(blink()).toBeDefined());
    // After the last blink the animation is finished and the caret stays visible.
    blink()!.finish();
    await expect(blink()?.playState ?? "finished").toBe("finished");
    await expect(getComputedStyle(layer).opacity).toBe("1");
    // Typing (or moving the caret) starts the blink again.
    await userEvent.keyboard("{End}x");
    await waitFor(() => expect(blink()?.playState).toBe("running"));
  },
};

const pixel =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const asset = (n: number) => `../assets/00000000-0000-4000-8000-${String(n).padStart(12, "0")}.png`;
/** Uploads prepared as the web app does, answered by the story. */
function imageUploads() {
  const waiting: { file: File; resolve: (path: string) => void; reject: (error: Error) => void }[] =
    [];
  return {
    waiting,
    async upload(file: File) {
      const image = await prepareImage(file);
      return new Promise<string>((resolve, reject) =>
        waiting.push({ file: image, resolve, reject }),
      );
    },
  };
}
/** A PNG; a noisy one is too large to send as it is. */
async function pngFile(width: number, height: number, noisy = false) {
  const canvas = Object.assign(document.createElement("canvas"), { width, height });
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#4a7";
  context.fillRect(0, 0, width, height);
  if (noisy) {
    const noise = context.createImageData(400, 400);
    for (let i = 0; i < noise.data.length; i++)
      noise.data[i] = i % 4 === 3 ? 255 : Math.floor(Math.random() * 256);
    context.putImageData(noise, 0, 0);
  }
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  return new File([blob!], "image.png", { type: "image/png" });
}
/** A paste or drag event carrying files, as the browser sends for screenshots and Finder drags. */
function transfer(type: string, files: File[], at?: { left: number; top: number; bottom: number }) {
  const data = new DataTransfer();
  for (const file of files) data.items.add(file);
  const position = at ? { clientX: at.left + 20, clientY: (at.top + at.bottom) / 2 } : {};
  const event =
    type === "paste"
      ? new Event(type, { bubbles: true, cancelable: true })
      : new MouseEvent(type, { bubbles: true, cancelable: true, ...position });
  Object.defineProperty(event, type === "paste" ? "clipboardData" : "dataTransfer", {
    value: data,
  });
  return event;
}

/** Pasted and dropped images upload while typing goes on, and land where they were put. */
export const ImageUploads: Story = {
  args: { markdown: "# 画像\n\n前の段落\n\n後の段落" },
  loaders: [() => ({ uploads: imageUploads() })],
  render: function Editor(args, { loaded }) {
    const [markdown, setMarkdown] = useState(args.markdown);
    return (
      <NoteView
        {...args}
        markdown={markdown}
        onChange={(next, persist) => {
          args.onChange(next, persist);
          setMarkdown(next);
        }}
        uploadImage={(loaded.uploads as ReturnType<typeof imageUploads>).upload}
        assetUrl={() => pixel}
      />
    );
  },
  play: async ({ canvasElement, userEvent, args, loaded }) => {
    const { waiting } = loaded.uploads as ReturnType<typeof imageUploads>;
    const canvas = within(canvasElement);
    const editor = await canvas.findByRole("textbox", { name: "Markdown本文" });
    const view = EditorView.findFromDOM(editor)!;
    const status = () => canvasElement.querySelector(".cm-image-uploading");
    view.focus();
    view.dispatch({ selection: { anchor: "# 画像\n\n前の段落".length } });
    editor.dispatchEvent(transfer("paste", [await pngFile(8, 8)]));
    await waitFor(() => expect(status()).toHaveTextContent("画像をアップロード中…"));
    await waitFor(() => expect(waiting).toHaveLength(1));
    // Typing goes on; the document never holds placeholder text.
    await userEvent.keyboard("続けて入力");
    await expect(args.onChange).toHaveBeenLastCalledWith(
      "# 画像\n\n前の段落続けて入力\n\n後の段落",
      false,
    );
    waiting[0]!.resolve(asset(1));
    await waitFor(() =>
      expect(view.state.sliceDoc()).toBe(
        `# 画像\n\n前の段落\n![画像](${asset(1)})\n続けて入力\n\n後の段落`,
      ),
    );
    await expect(status()).toBeNull();
    await waitFor(() => expect(canvas.getByRole("img", { name: "画像" })).toBeVisible());

    // A large image dropped at the end is scaled down before it is sent.
    const big = await pngFile(3000, 1500, true);
    const end = view.coordsAtPos(view.state.doc.length)!;
    const over = transfer("dragover", [big], end);
    editor.dispatchEvent(over);
    await expect(over.defaultPrevented).toBe(true);
    editor.dispatchEvent(transfer("drop", [big], end));
    await waitFor(() => expect(status()).not.toBeNull());
    await waitFor(() => expect(waiting).toHaveLength(2), { timeout: 10_000 });
    await expect(waiting[1]!.file.size).toBeLessThan(big.size);
    const bitmap = await createImageBitmap(waiting[1]!.file);
    await expect([bitmap.width, bitmap.height]).toEqual([2560, 1280]);
    waiting[1]!.resolve(asset(2));
    await waitFor(() =>
      expect(view.state.sliceDoc()).toBe(
        `# 画像\n\n前の段落\n![画像](${asset(1)})\n続けて入力\n\n後の段落\n![画像](${asset(2)})\n`,
      ),
    );

    // A failed upload leaves the text as it was and removes its placeholder.
    const before = view.state.sliceDoc();
    editor.dispatchEvent(transfer("paste", [await pngFile(8, 8)]));
    await waitFor(() => expect(waiting).toHaveLength(3));
    await expect(status()).not.toBeNull();
    waiting[2]!.reject(new Error("failed"));
    await waitFor(() => expect(status()).toBeNull());
    await expect(view.state.sliceDoc()).toBe(before);
  },
};
