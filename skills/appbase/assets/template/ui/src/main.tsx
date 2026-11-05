import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import { createClient, type Me } from "@appbase/sdk";

const client = createClient();

function App() {
  const [me, setMe] = useState<Me>();
  useEffect(() => {
    client.me().then(setMe);
  }, []);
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
        <p className="muted">まだ画面がありません。タスクで作りたいものを伝えてください。</p>
      </main>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
