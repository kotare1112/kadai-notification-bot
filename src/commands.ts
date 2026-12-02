// /kadai サブコマンドのハンドラ。戻り値は応答メッセージ本文。
import * as db from "./db.ts";
import { buildMessage, daysLeft, formatDeadline, formatName, parseDeadline, selectDue } from "./reminder.ts";

export type Options = Record<string, string | number | boolean | undefined>;

export async function add(d1: D1Database, userId: string, o: Options, now: number): Promise<string> {
  let dl: number;
  try {
    dl = parseDeadline(String(o.deadline ?? ""), now);
  } catch (e) {
    return `❌ ${(e as Error).message}`;
  }
  const course = o.course ? String(o.course) : null;
  const id = await db.add(d1, userId, String(o.title ?? ""), dl, course, now);
  return `✅ 登録しました (ID: ${id})\n締切: ${formatDeadline(dl)}`;
}

export async function list(d1: D1Database, userId: string, now: number): Promise<string> {
  const items = await db.listForDisplay(d1, userId, now);
  if (items.length === 0) return "未完了の課題はありません 🎉";
  return items
    .map((a) => {
      if (a.done) return `\`${a.id}\` ✅ 提出済み ${formatName(a)} — ${formatDeadline(a.deadline)}`;
      const n = daysLeft(a.deadline, now);
      const remain = a.deadline < now ? "期限切れ" : n > 0 ? `あと${n}日` : "今日まで";
      return `\`${a.id}\` ${formatName(a)} — ${formatDeadline(a.deadline)} (${remain})`;
    })
    .join("\n");
}

/** due: 自分の未完了のうち締切3日以内のもの。形式は定期通知と同じ。 */
export async function due(d1: D1Database, userId: string, now: number): Promise<string> {
  const items = selectDue(await db.listPending(d1, userId), now);
  return items.length === 0 ? "締切3日以内の課題はありません 🎉" : buildMessage(items, now);
}

export async function done(d1: D1Database, userId: string, o: Options): Promise<string> {
  const id = Number(o.id);
  return (await db.markDone(d1, userId, id)) ? `✅ ID ${id} を完了にしました` : `❌ ID ${id} の課題が見つかりません`;
}

export async function del(d1: D1Database, userId: string, o: Options): Promise<string> {
  const id = Number(o.id);
  return (await db.remove(d1, userId, id)) ? `🗑️ ID ${id} を削除しました` : `❌ ID ${id} の課題が見つかりません`;
}
