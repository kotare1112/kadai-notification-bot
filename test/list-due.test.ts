import { beforeEach, describe, expect, it } from "vitest";
import * as cmd from "../src/commands.ts";
import * as db from "../src/db.ts";
import { truncateReply } from "../src/discord.ts";
import { FRESH_MS, LAST_RESULT_KEY, processManualSync, type ListDeps, type ManualSyncMessage, type SyncOutcome } from "../src/sync.ts";
import { fakeD1 } from "./helpers.ts";

const jst = (y: number, mo: number, d: number, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h - 9, mi);
const NOW = jst(2026, 11, 11, 12, 0);
const MIN = 60_000;

let d1: D1Database;
beforeEach(async () => {
  d1 = fakeD1();
  await db.add(d1, "u1", "第1回課題", jst(2026, 11, 12, 17), "架空学入門", NOW);
  await db.add(d1, "u1", "遠い課題", jst(2026, 11, 30, 17), null, NOW);
  await db.add(d1, "u2", "他人の課題", jst(2026, 11, 12, 17), null, NOW);
});

const mk = (then?: ManualSyncMessage["then"]) => {
  const acks: number[] = [];
  return {
    acks,
    msg: { body: { type: "manual_sync" as const, interactionToken: "tok", then, userId: "u1" }, ack: () => void acks.push(1) },
  };
};
const deps = (last: string | null): ListDeps => ({
  now: () => NOW,
  lastResult: async () => last,
  render: (kind, userId) => (kind === "list" ? cmd.list(d1, userId, NOW) : cmd.due(d1, userId, NOW)),
});
const result = (o: object) => JSON.stringify({ at: NOW - 3 * MIN, ok: true, complete: true, total: 1, added: 0, updated: 0, completed: 0, ...o });
const okRun = (complete = true) => {
  let called = 0;
  const run = async (): Promise<SyncOutcome> => {
    called++;
    return { ok: true, complete, counts: { total: 2, added: 1, updated: 2, completed: 3 } };
  };
  return { run, calls: () => called };
};

describe("cmd.due", () => {
  it("自分の締切3日以内だけを通知と同じ形式で返す", async () => {
    const text = await cmd.due(d1, "u1", NOW);
    expect(text).toContain("第1回課題");
    expect(text).not.toContain("遠い課題");
    expect(text).not.toContain("他人の課題");
  });
  it("0件なら専用メッセージ", async () => {
    expect(await cmd.due(d1, "u3", NOW)).toBe("締切3日以内の課題はありません 🎉");
  });
});

describe("processManualSync then=list/due", () => {
  it("10分以内の完全な取り込みがあれば、取り込まずに DB の内容と注記で応答する", async () => {
    const { msg, acks } = mk("list");
    const { run, calls } = okRun();
    const edits: string[] = [];
    await processManualSync(msg, run, async (_t, c) => void edits.push(c), deps(result({})));
    expect(calls()).toBe(0);
    expect(edits[0].startsWith("(3分前に取得したデータ)\n\n")).toBe(true);
    expect(edits[0]).toContain("遠い課題");
    expect(acks).toHaveLength(1);
  });

  it.each([
    ["10分以上前", result({ at: NOW - FRESH_MS })],
    ["complete=false", result({ complete: false })],
    ["ok=false", JSON.stringify({ at: NOW - MIN, ok: false, code: "timeout" })],
    ["記録なし", null],
    ["壊れた JSON", "{"],
  ])("鮮度の条件を満たさない(%s)ときは取り込む", async (_n, last) => {
    const { msg } = mk("due");
    const { run, calls } = okRun();
    await processManualSync(msg, run, async () => {}, deps(last));
    expect(calls()).toBe(1);
  });

  it("取り込み成功: 要約 + 空行 + 本文", async () => {
    const { msg } = mk("due");
    const edits: string[] = [];
    await processManualSync(msg, okRun().run, async (_t, c) => void edits.push(c), deps(null));
    expect(edits).toEqual([
      `🔄 myFIT から最新の情報を取得しました(新規 1件 / 更新 2件 / 提出済み 3件)\n\n${await cmd.due(d1, "u1", NOW)}`,
    ]);
  });

  it("complete=false なら注記を添える", async () => {
    const { msg } = mk("list");
    const edits: string[] = [];
    await processManualSync(msg, okRun(false).run, async (_t, c) => void edits.push(c), deps(null));
    expect(edits[0]).toContain("※一部の授業を読み込めなかった");
  });

  it("取り込み失敗: 注記 + 保存済みの本文", async () => {
    const { msg, acks } = mk("list");
    const edits: string[] = [];
    await processManualSync(msg, async () => ({ ok: false, code: "busy" }), async (_t, c) => void edits.push(c), deps(null));
    expect(edits[0].startsWith("⚠️ myFIT から取得できなかったため、保存済みのデータを表示しています: 別の取り込みが実行中です")).toBe(true);
    expect(edits[0]).toContain("\n\n");
    expect(edits[0]).toContain("第1回課題");
    expect(acks).toHaveLength(1);
  });

  it("例外・edit 失敗でも ack する", async () => {
    const a = mk("list");
    await processManualSync(a.msg, async () => { throw new Error("boom"); }, async () => {}, deps(null));
    expect(a.acks).toHaveLength(1);
    const b = mk("list");
    await processManualSync(b.msg, okRun().run, async () => { throw new Error("edit"); }, deps(null));
    expect(b.acks).toHaveLength(1);
  });

  it("then が無ければ従来どおり(鮮度に関係なく取り込み、結果だけ返す)", async () => {
    const { msg } = mk(undefined);
    const { run, calls } = okRun();
    const edits: string[] = [];
    await processManualSync(msg, run, async (_t, c) => void edits.push(c), deps(result({})));
    expect(calls()).toBe(1);
    expect(edits).toEqual(["✅ myFIT の未提出: 2件(新規 1件 / 更新 2件 / 提出済み 3件)"]);
  });

  it("DB の last_result をそのまま渡しても鮮度判定できる", async () => {
    await db.setState(d1, LAST_RESULT_KEY, result({}));
    const raw = await db.getState(d1, LAST_RESULT_KEY);
    const { msg } = mk("list");
    const { run, calls } = okRun();
    await processManualSync(msg, run, async () => {}, deps(raw));
    expect(calls()).toBe(0);
  });
});

describe("truncateReply", () => {
  it("上限以内はそのまま", () => {
    expect(truncateReply("a".repeat(1990))).toBe("a".repeat(1990));
  });
  it("超えたら 1990 文字以内に切り詰めて「…(省略)」を付ける", () => {
    const t = truncateReply("あ".repeat(3000));
    expect(t.length).toBeLessThanOrEqual(1990);
    expect(t.endsWith("…(省略)")).toBe(true);
  });
  it("サロゲートペアを壊さない", () => {
    const t = truncateReply("😀".repeat(2000));
    expect(t.length).toBeLessThanOrEqual(1990);
    expect(t).not.toMatch(/[\ud800-\udbff]…/);
  });
  it("sync の応答にも適用される", async () => {
    const { msg } = mk(undefined);
    const edits: string[] = [];
    await processManualSync(msg, async () => ({ ok: false, code: "busy" }), async (_t, c) => void edits.push(c));
    expect(edits[0].length).toBeLessThanOrEqual(1990);
  });
});
