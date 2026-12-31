import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, spyOn, waitFor, within } from "storybook/test";
import { App } from "./App";
import { createMockApi, documentFixtures } from "../.storybook/fixtures";
import { expectReadableEditor } from "../.storybook/geometry";

const meta = {
  title: "Application/App",
  component: App,
  args: { initialId: documentFixtures[0]!.id },
  loaders: [() => ({ mock: createMockApi() })],
  render: (args, { loaded }) => <App {...args} api={loaded.mock.api} />,
} satisfies Meta<typeof App>;
export default meta;
type Story = StoryObj<typeof meta>;

function noteButtons(palette: HTMLElement) {
  return within(within(palette).getByRole("list", { name: "ノート" })).getAllByRole("button");
}

export const ExistingNote: Story = {
  play: async ({ canvasElement, userEvent, loaded }) => {
    const canvas = within(canvasElement);
    const editor = await canvas.findByRole("textbox", { name: "Markdown本文" });
    await expect(editor).toBeVisible();
    await expect(canvas.getAllByRole("textbox", { name: "Markdown本文" })).toHaveLength(1);
    expectReadableEditor(canvasElement);
    const tasks = canvas.getAllByRole("checkbox", { name: "チェックを切り替える" });
    await expect(tasks[0]).not.toBeChecked();
    await userEvent.click(tasks[0]!);
    const mock = loaded.mock as ReturnType<typeof createMockApi>;
    await waitFor(() => expect(mock.saved.at(-1)?.markdown).toContain("- [x] 切符を予約する"));
    await expect(canvas.getByRole("textbox", { name: "Markdown本文" })).toBeVisible();
  },
};

/** No save button or status text: ⌘S saves now (autosave runs after a pause). */
export const EditAndSave: Story = {
  play: async ({ canvasElement, userEvent, loaded }) => {
    const canvas = within(canvasElement);
    const editor = await canvas.findByRole("textbox", { name: "Markdown本文" });
    await expect(canvas.queryByRole("button", { name: "保存" })).not.toBeInTheDocument();
    await expect(canvas.queryByRole("button", { name: "プレビュー" })).not.toBeInTheDocument();
    await userEvent.click(editor);
    await userEvent.keyboard("{End}{Enter}ブラウザから追記した本文。");
    await expect(editor).toHaveTextContent("ブラウザから追記した本文。");
    await expect(canvasElement.querySelector('[role="status"]')).toBeNull();
    const mod = /Mac/.test(navigator.platform) ? "Meta" : "Control";
    await userEvent.keyboard(`{${mod}>}s{/${mod}}`);
    const mock = loaded.mock as ReturnType<typeof createMockApi>;
    await waitFor(() =>
      expect(mock.saved.at(-1)?.markdown).toContain("\nブラウザから追記した本文。"),
    );
    await expect(canvasElement.querySelector('[role="status"]')).toBeNull();
    expectReadableEditor(canvasElement);
  },
};

export const NewDocument: Story = {
  args: { initialId: null },
  play: async ({ canvasElement, userEvent, loaded }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "新規ノート" }));
    const editor = await canvas.findByRole("textbox", { name: "Markdown本文" });
    // The empty title line asks for a title.
    await expect(canvasElement.querySelector(".cm-title-placeholder")).toHaveTextContent(
      "タイトル",
    );
    await userEvent.click(editor);
    await userEvent.keyboard("{End}新しいノート{Enter}{Enter}ひとつの本文に入力します。");
    await expect(canvasElement.querySelector(".cm-title-placeholder")).toBeNull();
    const mod = /Mac/.test(navigator.platform) ? "Meta" : "Control";
    await userEvent.keyboard(`{${mod}>}s{/${mod}}`);
    const mock = loaded.mock as ReturnType<typeof createMockApi>;
    await waitFor(() =>
      expect(mock.saved.at(-1)?.markdown).toContain("ひとつの本文に入力します。"),
    );
    await expect(canvas.getByRole("button", { name: "ノート一覧" })).toHaveTextContent(
      "新しいノート",
    );
    await expect(canvas.getAllByRole("textbox", { name: "Markdown本文" })).toHaveLength(1);
  },
};

export const DeleteDocument: Story = {
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    const confirm = spyOn(window, "confirm").mockReturnValue(false);
    try {
      const remove = await canvas.findByRole("button", { name: "ノートを削除" });
      await userEvent.click(await canvas.findByRole("textbox", { name: "Markdown本文" }));
      await userEvent.keyboard("{Meta>}{Shift>}D{/Shift}{/Meta}");
      await expect(remove).toBeVisible();
      await expect(confirm).toHaveBeenCalledTimes(1);
      await expect(confirm).toHaveBeenCalledWith("「週末のメモ」を削除しますか？");
      confirm.mockReturnValue(true);
      await userEvent.keyboard("{Meta>}{Shift>}D{/Shift}{/Meta}");
      await waitFor(() => expect(remove).not.toBeInTheDocument());
      await userEvent.click(canvas.getByRole("button", { name: "ノート一覧" }));
      const list = within(await canvas.findByRole("dialog", { name: "ノート一覧" }));
      await expect(list.queryByRole("button", { name: "週末のメモ" })).not.toBeInTheDocument();
      await expect(list.getByRole("button", { name: "仕事の記録" })).toBeVisible();
    } finally {
      confirm.mockRestore();
    }
  },
};

export const PinDocument: Story = {
  args: { initialId: documentFixtures[2]!.id },
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    const pin = await canvas.findByRole("button", { name: "ノートをピン留め" });
    await userEvent.click(pin);
    await waitFor(() =>
      expect(canvas.getByRole("button", { name: "ピン留めを解除" })).toHaveAttribute(
        "aria-pressed",
        "true",
      ),
    );
    await userEvent.click(canvas.getByRole("button", { name: "ノート一覧" }));
    const palette = await canvas.findByRole("dialog", { name: "ノート一覧" });
    const contents = within(palette);
    await expect(palette).toHaveTextContent("ピン留め");
    await expect(noteButtons(palette)[0]).toHaveTextContent("読書ノート");
    await userEvent.click(contents.getByRole("checkbox", { name: "本文も検索" }));
    await userEvent.type(contents.getByRole("searchbox", { name: "本文も検索" }), "週末");
    await waitFor(() => expect(noteButtons(palette)[0]).toHaveTextContent("読書ノート"));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(palette).not.toBeVisible());
    await userEvent.click(canvas.getByRole("button", { name: "ピン留めを解除" }));
    await waitFor(() =>
      expect(canvas.getByRole("button", { name: "ノートをピン留め" })).toHaveAttribute(
        "aria-pressed",
        "false",
      ),
    );
  },
};

export const PasteUndoAndSave: Story = {
  play: async ({ canvasElement, userEvent, loaded }) => {
    const canvas = within(canvasElement);
    const editor = await canvas.findByRole("textbox", { name: "Markdown本文" });
    const source =
      "# 貼り付け 😀\n\n- first\n- second\n\n- [ ] todo\n\n```md\n- [ ] not a task\n```\n\n本文と **強調** をそのまま保存。";
    const mod = /Mac/.test(navigator.platform) ? "Meta" : "Control";
    await userEvent.click(editor);
    await userEvent.keyboard(`{${mod}>}a{/${mod}}`);
    await userEvent.paste(source);
    await waitFor(() =>
      expect(canvas.getAllByRole("checkbox", { name: "チェックを切り替える" })).toHaveLength(1),
    );
    await expect(editor).toHaveTextContent("貼り付け 😀");
    await userEvent.keyboard(`{${mod}>}z{/${mod}}`);
    await expect(editor).not.toHaveTextContent("貼り付け 😀");
    await userEvent.keyboard(`{${mod}>}{Shift>}z{/Shift}{/${mod}}`);
    await expect(editor).toHaveTextContent("貼り付け 😀");
    await userEvent.keyboard(`{${mod}>}s{/${mod}}`);
    const mock = loaded.mock as ReturnType<typeof createMockApi>;
    await waitFor(() => expect(mock.saved.at(-1)?.markdown).toBe(source));
    await expect(editor).toBeVisible();
    expectReadableEditor(canvasElement);
  },
};

export const EditingShortcuts: Story = {
  play: async ({ canvasElement, userEvent, loaded }) => {
    const canvas = within(canvasElement);
    const editor = await canvas.findByRole("textbox", { name: "Markdown本文" });
    const mod = /Mac/.test(navigator.platform) ? "Meta" : "Control";
    await userEvent.click(editor);
    await userEvent.keyboard(`{${mod}>}a{/${mod}}`);
    await userEvent.paste("# Shortcuts\n\nalpha");
    await userEvent.keyboard(`{${mod}>}{End}{/${mod}}{Shift>}{Home}{/Shift}{${mod}>}b{/${mod}}`);
    await expect(editor).toHaveTextContent("**alpha**");
    await userEvent.keyboard(`{${mod}>}s{/${mod}}`);
    const mock = loaded.mock as ReturnType<typeof createMockApi>;
    await waitFor(() => expect(mock.saved.at(-1)?.markdown).toBe("# Shortcuts\n\n**alpha**"));
    // The page title follows the note's title.
    await waitFor(() => expect(document.title).toBe("Shortcuts — Descartes"));
  },
};

/** ⌘P opens the note switcher: recent notes first, then the rest; type, ↑↓ and Return. */
export const SwitchNotes: Story = {
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    const editor = await canvas.findByRole("textbox", { name: "Markdown本文" });
    expectReadableEditor(canvasElement);
    await userEvent.click(editor);
    const mod = /Mac/.test(navigator.platform) ? "Meta" : "Control";
    await userEvent.keyboard(`{${mod}>}p{/${mod}}`);
    const palette = await canvas.findByRole("dialog", { name: "ノート一覧" });
    const search = within(palette).getByRole("searchbox", { name: "ノートを検索" });
    await waitFor(() => expect(search).toHaveFocus());
    // The note opened in this story comes first, under 最近.
    await waitFor(() => expect(noteButtons(palette)[0]).toHaveTextContent("週末のメモ"));
    await expect(palette).toHaveTextContent("最近");
    await userEvent.keyboard("読書{Enter}");
    await waitFor(() =>
      expect(canvas.getByRole("textbox", { name: "Markdown本文" })).toHaveTextContent(
        "週末に本を読む",
      ),
    );
    await expect(palette).not.toBeVisible();
    await expect(canvas.getByRole("button", { name: "ノート一覧" })).toHaveTextContent(
      "読書ノート",
    );
    // Arrow keys choose, Escape closes without switching.
    await userEvent.click(canvas.getByRole("button", { name: "ノート一覧" }));
    await waitFor(() =>
      expect(within(palette).getByRole("searchbox", { name: "ノートを検索" })).toHaveFocus(),
    );
    await userEvent.keyboard("{ArrowDown}");
    await expect(noteButtons(palette)[1]).toHaveClass("active");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(palette).not.toBeVisible());
    await expect(canvas.getByRole("button", { name: "ノート一覧" })).toHaveTextContent(
      "読書ノート",
    );
    // Full-text search shows snippets.
    await userEvent.click(canvas.getByRole("button", { name: "ノート一覧" }));
    await userEvent.click(within(palette).getByRole("checkbox", { name: "本文も検索" }));
    await userEvent.type(
      within(palette).getByRole("searchbox", { name: "本文も検索" }),
      "ブラウザ",
    );
    await waitFor(() =>
      expect(within(palette).getByRole("button", { name: /仕事の記録/ })).toBeVisible(),
    );
  },
};

export const SearchWithKeyboard: Story = {
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "ノート一覧" }));
    const palette = await canvas.findByRole("dialog", { name: "ノート一覧" });
    const contents = within(palette);
    const search = contents.getByRole("searchbox", { name: "ノートを検索" });
    await waitFor(() => expect(search).toHaveFocus());
    await contents.findByRole("button", { name: "読書ノート" });

    // Headless browsers have no system keyboard; emulate its change to the visual viewport.
    const viewport = window.visualViewport!;
    const visibleHeight = 300;
    const viewportTop = 24;
    const height = spyOn(viewport, "height", "get").mockReturnValue(visibleHeight);
    const top = spyOn(viewport, "offsetTop", "get").mockReturnValue(viewportTop);
    try {
      viewport.dispatchEvent(new Event("resize"));
      const bounds = palette.getBoundingClientRect();
      await expect(bounds.top).toBeGreaterThanOrEqual(viewportTop);
      await expect(bounds.bottom).toBeLessThanOrEqual(viewportTop + visibleHeight);

      await userEvent.keyboard("読書");
      await waitFor(() => expect(noteButtons(palette)).toHaveLength(1));
      const result = contents.getByRole("button", { name: "読書ノート" });
      const list = contents.getByRole("list", { name: "ノート" }).getBoundingClientRect();
      const row = result.getBoundingClientRect();
      await expect(row.top).toBeGreaterThanOrEqual(list.top);
      await expect(row.bottom).toBeLessThanOrEqual(list.bottom);
      await userEvent.click(result);
      await expect(palette).not.toBeVisible();
    } finally {
      top.mockRestore();
      height.mockRestore();
      viewport.dispatchEvent(new Event("resize"));
    }
  },
};

/** Tab switches the search to the note text; a query no title matches offers the same. */
export const FullTextFromKeyboard: Story = {
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "ノート一覧" }));
    const palette = await canvas.findByRole("dialog", { name: "ノート一覧" });
    const contents = within(palette);
    const mode = contents.getByRole("checkbox", { name: "本文も検索" });
    await waitFor(() =>
      expect(contents.getByRole("searchbox", { name: "ノートを検索" })).toHaveFocus(),
    );
    await contents.findByRole("button", { name: "読書ノート" });
    await userEvent.keyboard("{Tab}");
    await expect(mode).toBeChecked();
    await expect(contents.getByRole("searchbox", { name: "本文も検索" })).toHaveFocus();
    await userEvent.keyboard("{Tab}");
    await expect(mode).not.toBeChecked();
    // Words found only in a note's text: Return on the offered row searches the text.
    await userEvent.keyboard("回帰テスト");
    const offer = await contents.findByRole("button", { name: "本文を検索: 回帰テスト" });
    await expect(offer).toHaveClass("active");
    await expect(palette).not.toHaveTextContent("見つかりません");
    await userEvent.keyboard("{Enter}");
    await expect(mode).toBeChecked();
    await expect(contents.getByRole("searchbox", { name: "本文も検索" })).toHaveValue("回帰テスト");
    await waitFor(() => expect(contents.getByRole("button", { name: /仕事の記録/ })).toBeVisible());
    // Clicking the row does the same and keeps typing in the search field.
    await userEvent.keyboard("{Tab}");
    await userEvent.click(await contents.findByRole("button", { name: "本文を検索: 回帰テスト" }));
    await expect(mode).toBeChecked();
    await expect(contents.getByRole("searchbox", { name: "本文も検索" })).toHaveFocus();
  },
};

export const ListError: Story = {
  args: { initialId: null },
  loaders: [() => ({ mock: createMockApi({ listError: "文書一覧を読み込めませんでした。" }) })],
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "ノート一覧" }));
    await expect(within(canvasElement).findByRole("alert")).resolves.toHaveTextContent(
      "文書一覧を読み込めませんでした。",
    );
  },
};

export const RemoveMemoFolder: Story = {
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    const open = await canvas.findByRole("button", { name: "ノート一覧" });
    await userEvent.click(open);
    const view = within(await canvas.findByRole("dialog", { name: "ノート一覧" }));
    const selected = (name: string) => view.getByRole("button", { name, pressed: true });
    await userEvent.click(await view.findByRole("button", { name: "メモ" }));
    await expect(view.queryByRole("button", { name: "名前変更" })).toBeNull();
    const remove = view.getByRole("button", { name: "フォルダを削除" });
    const confirm = spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
    try {
      await userEvent.click(remove);
      await expect(selected("メモ")).toBeVisible();
      await userEvent.click(remove);
      await waitFor(() => expect(selected("すべて")).toBeVisible());
    } finally {
      confirm.mockRestore();
    }
    await expect(view.queryByRole("button", { name: "メモ" })).toBeNull();
    await expect(view.getByRole("button", { name: "読書ノート" })).toBeVisible();
    await userEvent.click(view.getByRole("searchbox"));
    await userEvent.keyboard("{Escape}");
    await userEvent.click(canvas.getByRole("button", { name: "フォルダを変更" }));
    const menu = within(await canvas.findByRole("dialog", { name: "フォルダを変更" }));
    await userEvent.click(await menu.findByRole("button", { name: "フォルダなし", pressed: true }));
    await userEvent.click(open);
    await userEvent.click(await view.findByRole("searchbox"));
    await userEvent.keyboard("{ArrowRight}");
    await expect(selected("すべて")).toBeVisible();
    await userEvent.click(view.getByRole("button", { name: "フォルダを新規作成" }));
    await userEvent.type(view.getByRole("textbox", { name: "フォルダ名" }), "メモ{Enter}");
    await waitFor(() => expect(selected("メモ")).toBeVisible());
    await expect(view.getByRole("button", { name: "読書ノート" })).toBeVisible();
  },
};

export const ManageFolders: Story = {
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "ノート一覧" }));
    const palette = await canvas.findByRole("dialog", { name: "ノート一覧" });
    const view = within(palette);
    const filter = (name: string) => view.getByRole("button", { name, pressed: true });
    await userEvent.click(view.getByRole("button", { name: "フォルダを新規作成" }));
    await userEvent.type(view.getByRole("textbox", { name: "フォルダ名" }), "ブログ");
    await userEvent.click(view.getByRole("button", { name: "作成" }));
    await waitFor(() => expect(filter("ブログ")).toBeVisible());
    await expect(view.queryByRole("button", { name: "読書ノート" })).toBeNull();
    await expect(view.queryByRole("combobox")).toBeNull();
    const search = view.getByRole("searchbox");
    await userEvent.click(search);
    await userEvent.keyboard("{ArrowRight}");
    await expect(filter("すべて")).toBeVisible();
    await userEvent.click(view.getByRole("button", { name: "読書ノート" }));
    const change = await canvas.findByRole("button", { name: "フォルダを変更" });
    await waitFor(() => expect(change).toBeEnabled());
    await userEvent.click(change);
    const menu = await canvas.findByRole("dialog", { name: "フォルダを変更" });
    await userEvent.click(await within(menu).findByRole("button", { name: "ブログ" }));
    await waitFor(() => expect(menu).not.toBeInTheDocument());
    await userEvent.click(canvas.getByRole("button", { name: "ノート一覧" }));
    await userEvent.click(await view.findByRole("searchbox"));
    await userEvent.keyboard("{ArrowLeft}");
    await expect(filter("ブログ")).toBeVisible();
    await waitFor(() => expect(noteButtons(palette)).toHaveLength(1));
    await expect(noteButtons(palette)[0]).toHaveTextContent("読書ノート");
    await userEvent.click(view.getByRole("button", { name: "名前変更" }));
    await userEvent.clear(view.getByRole("textbox", { name: "フォルダ名" }));
    await userEvent.type(view.getByRole("textbox", { name: "フォルダ名" }), "原稿{Enter}");
    await waitFor(() => expect(filter("原稿")).toBeVisible());
    await expect(palette.scrollWidth).toBeLessThanOrEqual(palette.clientWidth);
    const confirm = spyOn(window, "confirm").mockReturnValue(true);
    try {
      await userEvent.click(view.getByRole("button", { name: "フォルダを削除" }));
      await waitFor(() => expect(filter("すべて")).toBeVisible());
      await userEvent.click(view.getByRole("button", { name: "メモ" }));
      await expect(noteButtons(palette)).toHaveLength(3);
    } finally {
      confirm.mockRestore();
    }
  },
};
