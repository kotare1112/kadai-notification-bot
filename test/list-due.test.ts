import { beforeEach, describe, expect, it } from "vitest";
import * as cmd from "../src/commands.ts";
import * as db from "../src/db.ts";
import { listOrDue, type Env } from "../src/index.ts";
import { truncateReply } from "../src/discord.ts";
import { FRESH_MS, LAST_RESULT_KEY, LOCK_KEY, processManualSync, type ListDeps, type ManualSyncMessage, type SyncOutcome } from "../src/sync.ts";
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

const mk = (then: ManualSyncMessage["then"], unlocked?: boolean) => {
  const acks: number[] = [];
  return {
    acks,
    msg: { body: { type: "manual_sync" as const, interactionToken: "tok", then, userId: "u1", unlocked }, ack: () => void acks.push(1) },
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

describe("cmd.list", () => {
  it("提出済み(締切前)は ✅ 提出済み 付きで出し、締切を過ぎた提出済みは出さない", async () => {
    const a = await db.add(d1, "u1", "提出済みの課題", jst(2026, 11, 20, 17), null, NOW);
    const b = await db.add(d1, "u1", "古い提出済み", jst(2026, 11, 5, 17), null, NOW);
    await db.markDone(d1, "u1", a);
    await db.markDone(d1, "u1", b);
    const text = await cmd.list(d1, "u1", NOW);
    expect(text).toContain(`\`${a}\` ✅ 提出済み 提出済みの課題 — 11/20(金) 17:00`);
    expect(text).not.toContain("古い提出済み");
    expect(text).toContain("第1回課題");
    expect(text.split("\n").find((l) => l.includes("提出済みの課題"))).not.toContain("あと");
  });
});

describe("cmd.due", () => {
  it("提出済みは出さない", async () => {
    const a = await db.add(d1, "u1", "提出済みの課題", jst(2026, 11, 12, 18), null, NOW);
    await db.markDone(d1, "u1", a);
    expect(await cmd.due(d1, "u1", NOW)).not.toContain("提出済みの課題");
  });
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

  it("unlocked なら10分以内の取り込みがあっても省略せず取り込み、先頭に解除の注記を付ける", async () => {
    const { msg } = mk("list", true);
    const { run, calls } = okRun();
    const edits: string[] = [];
    await processManualSync(msg, run, async (_t, c) => void edits.push(c), deps(result({})));
    expect(calls()).toBe(1);
    expect(edits[0].startsWith("🔓 停止を解除しました\n\n🔄 myFIT から最新の情報を取得しました")).toBe(true);
  });

  it("unlocked で取り込みに失敗しても先頭に解除の注記を付ける", async () => {
    const { msg } = mk("due", true);
    const edits: string[] = [];
    await processManualSync(msg, async () => ({ ok: false, code: "timeout" }), async (_t, c) => void edits.push(c), deps(null));
    expect(edits[0].startsWith("🔓 停止を解除しました\n\n⚠️ myFIT から取得できなかった")).toBe(true);
  });

  it("unlocked でなければ解除の注記は付かない", async () => {
    const { msg } = mk("list");
    const edits: string[] = [];
    await processManualSync(msg, okRun().run, async (_t, c) => void edits.push(c), deps(null));
    expect(edits[0]).not.toContain("🔓");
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
  it("取り込み後の応答にも適用される", async () => {
    await db.add(d1, "u1", "あ".repeat(3000), jst(2026, 11, 12, 17), null, NOW);
    const { msg } = mk("list");
    const edits: string[] = [];
    await processManualSync(msg, okRun().run, async (_t, c) => void edits.push(c), deps(null));
    expect(edits[0].length).toBeLessThanOrEqual(1990);
  });
});

describe("listOrDue の unlock", () => {
  const setup = () => {
    const sent: unknown[] = [];
    const env = {
      DB: d1,
      DISCORD_OWNER_ID: "u1",
      MYFIT_ID: "id",
      MYFIT_PASSWORD: "pw",
      SYNC_QUEUE: { send: async (m: unknown) => void sent.push(m) },
    } as unknown as Env;
    return { env, sent };
  };
  const body = async (r: Response) => (await r.json()) as { type: number; data?: { content: string; flags?: number } };

  it("持ち主以外は拒否し、ロックも解除しない", async () => {
    const { env, sent } = setup();
    await db.setState(d1, LOCK_KEY, "1");
    const r = await body(await listOrDue("list", env, "u2", "tok", NOW, true));
    expect(r.data?.content).toBe("❌ 停止の解除は Bot の持ち主だけが使えます");
    expect(r.data?.flags).toBe(64);
    expect(await db.getState(d1, LOCK_KEY)).toBe("1");
    expect(sent).toHaveLength(0);
  });

  it("持ち主ならロックを解除し、unlocked 付きでキューに積んで遅延応答", async () => {
    const { env, sent } = setup();
    await db.setState(d1, LOCK_KEY, "1");
    const r = await body(await listOrDue("due", env, "u1", "tok", NOW, true));
    expect(r.type).toBe(5);
    expect(await db.getState(d1, LOCK_KEY)).toBeNull();
    expect(sent).toEqual([{ type: "manual_sync", interactionToken: "tok", then: "due", userId: "u1", unlocked: true }]);
  });

  it("未設定で即時応答になる場合も先頭に解除の注記が付く", async () => {
    const { env } = setup();
    env.MYFIT_PASSWORD = undefined;
    const r = await body(await listOrDue("list", env, "u1", "tok", NOW, true));
    expect(r.data?.content.startsWith("🔓 停止を解除しました\n\n")).toBe(true);
  });

  it("unlock なしでロック中なら従来どおり注記付きで即時応答", async () => {
    const { env, sent } = setup();
    await db.setState(d1, LOCK_KEY, "1");
    const r = await body(await listOrDue("list", env, "u1", "tok", NOW, false));
    expect(r.data?.content).toContain("`/kadai list unlock:true` で解除");
    expect(sent).toHaveLength(0);
  });
});
