import { createClient } from "@appbase/sdk";

const client = createClient();

/** An element with its properties and children. Text is always set as text, never as HTML. */
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

const root = document.getElementById("root")!;
root.replaceChildren(el("p", { className: "muted" }, "読み込み中…"));

async function start() {
  const [me, memo] = await Promise.all([client.me(), client.call<string>("getMemo")]);

  const text = el("textarea", { id: "memo", rows: 6, maxLength: 1000, value: memo });
  const save = el("button", { textContent: "保存" });
  const status = el("span", { className: "muted" });
  status.setAttribute("role", "status");
  const error = el("p", { hidden: true });
  error.setAttribute("role", "alert");

  const count = () => { status.textContent = `${text.value.length} / 1,000`; };
  count();
  text.addEventListener("input", () => {
    save.disabled = false;
    error.hidden = true;
    count();
  });
  save.addEventListener("click", async () => {
    save.disabled = text.disabled = true;
    save.textContent = "保存中…";
    error.hidden = true;
    try {
      await client.call("saveMemo", { text: text.value });
      status.textContent = "保存しました";
    } catch {
      save.disabled = false;
      error.textContent = "保存結果を確認できませんでした。内容を控えて画面を更新してください。";
      error.hidden = false;
    } finally {
      text.disabled = false;
      save.textContent = "保存";
    }
  });

  const title = el("h1", {}, me.app.name);
  if (me.app.env !== "prod") title.append(el("span", { className: "env" }, me.app.env));
  const logout = el("button", { className: "link", textContent: "ログアウト", onclick: () => client.logout() });
  root.replaceChildren(
    el("header", {}, title, el("div", { className: "muted" }, `${me.name} `, logout)),
    el("main", {}, el("label", { htmlFor: "memo" }, "自分のメモ"), text, el("div", { className: "actions" }, save, status), error),
  );
}

start().catch(() => {
  const error = el("p", {}, "メモを読み込めませんでした。画面を更新してください。");
  error.setAttribute("role", "alert");
  root.replaceChildren(error);
});
