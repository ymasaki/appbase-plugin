async function test({ call }) {
  const me = { id: "alice", roles: ["member"] };
  const other = { id: "bob", roles: ["member"] };
  await call(me, "saveMemo", { text: "下書き", id: "bob" });
  if (await call(me, "getMemo") !== "下書き") throw Error("自分のメモを読める");
  if (await call(other, "getMemo") !== "") throw Error("他の人には見えない");
  await call(me, "saveMemo", { text: "確定" });
  if (await call(me, "getMemo") !== "確定") throw Error("編集を保存できる");
}
