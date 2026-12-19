import type { Context } from "@appbase/sdk/server";

// The signed-in person comes from AppBase. A caller cannot choose another person's id.
export const actions = {
  async getMemo({ db, user }: Context) {
    const memo = await db.table<{ text: string }>("memo").get(user.id);
    return memo?.text ?? "";
  },

  async saveMemo({ db, user }: Context, { text }: { text: string }) {
    if (typeof text !== "string" || text.length > 1000) throw Error("メモは1,000字以内で入力してください");
    return db.transaction(async (tx) => {
      const memos = tx.table<{ text: string }>("memo");
      const current = await memos.get(user.id);
      if (current) await memos.update(user.id, { text }, current.revision);
      else await memos.create({ text }, user.id);
      return text;
    });
  },
};
