import { verifyKey } from "discord-interactions";
import * as cmd from "./commands.ts";
import * as db from "./db.ts";
import { CRON_REMIND, CRON_SYNC } from "./cron.ts";
import { editOriginalResponse, notifier, truncateReply } from "./discord.ts";
import { scrapeMyfit } from "./myfit/scrape.ts";
import { buildMessage, selectDue } from "./reminder.ts";
import { describeFailure, LAST_RESULT_KEY, LOCK_KEY, ownerId, UNLOCKED_NOTE, processManualSync, runSync, unlock, type ListKind, type ManualSyncMessage } from "./sync.ts";

export interface Env {
  DB: D1Database;
  DISCORD_TOKEN: string;
  DISCORD_PUBLIC_KEY: string;
  DISCORD_APPLICATION_ID: string;
  /** シークレット。自分の Discord ユーザー ID */
  DISCORD_OWNER_ID?: string;
  /** シークレット。通知を送るチャンネルの ID。未登録なら DM で送る */
  DISCORD_CHANNEL_ID?: string;
  BROWSER: Fetcher;
  SYNC_QUEUE: Queue<ManualSyncMessage>;
  MYFIT_ID?: string;
  MYFIT_PASSWORD?: string;
}

interface Option {
  name: string;
  type: number;
  value?: string | number | boolean;
  options?: Option[];
}

interface Interaction {
  type: number;
  token: string;
  member?: { user: { id: string } };
  user?: { id: string };
  data?: { name: string; options?: Option[] };
}

// 返信はチャンネルの通常メッセージにする(ephemeral だと Discord を閉じると消えるため)。
// 持ち主以外への拒否メッセージだけは本人にだけ見せる。
const EPHEMERAL = 64;
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
const reply = (content: string) => json({ type: 4, data: { content: truncateReply(content) } });
const replyPrivate = (content: string) => json({ type: 4, data: { content, flags: EPHEMERAL } });
const deferReply = () => json({ type: 5 });

async function handleInteraction(req: Request, env: Env): Promise<Response> {
  const signature = req.headers.get("X-Signature-Ed25519");
  const timestamp = req.headers.get("X-Signature-Timestamp");
  const body = await req.text();
  if (!signature || !timestamp || !(await verifyKey(body, signature, timestamp, env.DISCORD_PUBLIC_KEY))) {
    return new Response("invalid request signature", { status: 401 });
  }

  const it = JSON.parse(body) as Interaction;
  if (it.type === 1) return json({ type: 1 }); // PING -> PONG
  if (it.type !== 2 || it.data?.name !== "kadai") return new Response("unsupported", { status: 400 });

  const userId = it.member?.user.id ?? it.user?.id;
  const sub = it.data.options?.[0];
  if (!userId || !sub) return new Response("bad request", { status: 400 });
  const o: cmd.Options = Object.fromEntries((sub.options ?? []).map((x) => [x.name, x.value]));
  const now = Date.now();

  switch (sub.name) {
    case "add":
      return reply(await cmd.add(env.DB, userId, o, now));
    case "list":
    case "due":
      return listOrDue(sub.name, env, userId, it.token, now, o.unlock === true);
    case "done":
      return reply(await cmd.done(env.DB, userId, o));
    case "delete":
      return reply(await cmd.del(env.DB, userId, o));
    default:
      return new Response("unknown subcommand", { status: 400 });
  }
}

const render = (kind: ListKind, d1: D1Database, userId: string, now: number) =>
  kind === "list" ? cmd.list(d1, userId, now) : cmd.due(d1, userId, now);

/**
 * list / due。持ち主で取り込み可能なら myFIT から取り込んでから表示(遅延応答)、そうでなければ DB の内容を即時応答する。
 * unlock:true は持ち主だけ。停止を解除してから、10 分以内の省略をせず必ず取り込む。
 */
export async function listOrDue(kind: ListKind, env: Env, userId: string, token: string, now: number, unlockRequested: boolean): Promise<Response> {
  const isOwner = userId === ownerId(env);
  if (unlockRequested && !isOwner) return replyPrivate("❌ 停止の解除は Bot の持ち主だけが使えます");
  if (unlockRequested) await unlock(env.DB);
  const head = unlockRequested ? `${UNLOCKED_NOTE}\n\n` : "";
  const body = async () => `${head}${await render(kind, env.DB, userId, now)}`;
  const configured = isOwner && !!env.MYFIT_ID && !!env.MYFIT_PASSWORD;
  if (!configured) return reply(await body());
  if ((await db.getState(env.DB, LOCK_KEY)) === "1") {
    return reply(`⚠️ myFIT の自動取り込みが停止中のため、保存済みのデータを表示しています(\`/kadai list unlock:true\` で解除)\n\n${await body()}`);
  }
  try {
    await env.SYNC_QUEUE.send({ type: "manual_sync", interactionToken: token, then: kind, userId, unlocked: unlockRequested } satisfies ManualSyncMessage);
  } catch (e) {
    console.error("sync enqueue failed", (e as Error)?.name);
    return reply(`⚠️ myFIT の取り込みを受け付けられなかったため、保存済みのデータを表示しています\n\n${await body()}`);
  }
  return deferReply();
}

async function sendReminders(env: Env, now: number): Promise<void> {
  const byUser = new Map<string, Awaited<ReturnType<typeof db.listPending>>>();
  for (const a of selectDue(await db.listPending(env.DB), now)) {
    byUser.set(a.user_id, [...(byUser.get(a.user_id) ?? []), a]);
  }
  const send = notifier(env.DISCORD_TOKEN, env.DISCORD_CHANNEL_ID);
  for (const [userId, items] of byUser) {
    try {
      await send(userId, buildMessage(items, now));
    } catch (e) {
      console.error(`通知の送信に失敗しました: user_id=${userId}`, e);
    }
  }
}

/** 定時の取り込み。成功時は何も送らず、失敗時だけ持ち主に知らせる。ロック中・未設定・他の取り込みが実行中のときは静かに何もしない。 */
async function syncMyfit(env: Env, now: number): Promise<void> {
  const owner = ownerId(env);
  if (!owner) return;
  const r = await runSync(env, (cred) => scrapeMyfit(env.BROWSER, cred), now);
  if (r.ok || r.code === "locked" || r.code === "not_configured" || r.code === "busy") return;
  try {
    await notifier(env.DISCORD_TOKEN, env.DISCORD_CHANNEL_ID)(owner, `⚠️ ${describeFailure(r.code)}`);
  } catch (e) {
    console.error("エラー通知の送信に失敗しました", e);
  }
}

export default {
  async fetch(req, env): Promise<Response> {
    if (req.method !== "POST") return new Response("kadai-notification-bot", { status: 200 });
    return handleInteraction(req, env);
  },
  async queue(batch, env): Promise<void> {
    for (const msg of batch.messages) {
      await processManualSync(
        msg,
        () => runSync(env, (cred) => scrapeMyfit(env.BROWSER, cred), Date.now()),
        (token, content) => editOriginalResponse(env.DISCORD_APPLICATION_ID, token, content),
        {
          now: Date.now,
          lastResult: () => db.getState(env.DB, LAST_RESULT_KEY),
          render: (kind, userId) => render(kind, env.DB, userId, Date.now()),
        },
      );
    }
  },
  async scheduled(event, env, ctx): Promise<void> {
    switch (event.cron) {
      case CRON_SYNC:
        ctx.waitUntil(syncMyfit(env, event.scheduledTime));
        break;
      case CRON_REMIND:
        ctx.waitUntil(sendReminders(env, event.scheduledTime));
        break;
      default:
        console.error(`未知の cron です: ${event.cron}`);
    }
  },
} satisfies ExportedHandler<Env, ManualSyncMessage>;
