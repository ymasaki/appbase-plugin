import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import { createClient, type Me } from "@appbase/sdk";

const client = createClient();

function App() {
  const [me, setMe] = useState<Me>();
  const [text, setText] = useState("");
  const [state, setState] = useState<"loading" | "ready" | "saving" | "saved">("loading");
  const [error, setError] = useState("");
  useEffect(() => {
    Promise.all([client.me(), client.call<string>("getMemo")]).then(([member, memo]) => {
      setMe(member);
      setText(memo);
      setState("ready");
    }, () => setError("メモを読み込めませんでした。画面を更新してください。"));
  }, []);

  async function save() {
    if (state !== "ready") return;
    setError("");
    setState("saving");
    try {
      await client.call("saveMemo", { text });
      setState("saved");
    } catch {
      setState("ready");
      setError("保存結果を確認できませんでした。内容を控えて画面を更新してください。");
    }
  }
  if (!me && error) return <p role="alert">{error}</p>;
  if (!me) return <p className="muted">読み込み中…</p>;
  return (
    <>
      <header>
        <h1>
          {me.app.name}
          {me.app.env !== "prod" && <span className="env">{me.app.env}</span>}
        </h1>
        <div className="muted">
          {me.name}{" "}
          <button className="link" onClick={() => client.logout()}>
            ログアウト
          </button>
        </div>
      </header>
      <main>
        <label htmlFor="memo">自分のメモ</label>
        <textarea id="memo" rows={6} maxLength={1000} value={text} disabled={state === "saving"}
          onChange={(event) => { setText(event.target.value); setState("ready"); setError(""); }} />
        <div className="actions">
          <button disabled={state !== "ready"} onClick={save}>{state === "saving" ? "保存中…" : "保存"}</button>
          <span className="muted" role="status">{state === "saved" ? "保存しました" : text.length + " / 1,000"}</span>
        </div>
        {error && <p role="alert">{error}</p>}
      </main>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
