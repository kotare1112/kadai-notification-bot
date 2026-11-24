// myFIT 取り込みの司令塔。ロック判定・スクレイプ・DB 反映・結果の記録を行う。
// 失敗したログインは自動で再試行しない(パスワード誤りが 5 回続くとアカウントがロックされるため)。
import * as db from "./db.ts";
import { MyfitError, type MyfitCredentials, type MyfitErrorCode } from "./myfit/errors.ts";
import type { RawItem } from "./myfit/extract.ts";
import { truncateReply } from "./discord.ts";
import { toSyncItems, type SyncCounts } from "./myfit/sync.ts";

export const LOCK_KEY = "myfit_locked";
export const LAST_RESULT_KEY = "myfit_last_result";
export const RUNNING_KEY = "myfit_running";
// 実行中フラグがこれより古ければ、異常終了で残ったものとみなして無視する
export const RUNNING_TTL_MS = 5 * 60 * 1000;
// 人が確認するまで自動ログインを止める失敗(パスワード誤り・不審なサインインとして扱われたもの)
const LOCKING_CODES: MyfitErrorCode[] = ["bad_password", "mfa_required", "blocked"];

export interface SyncEnv {
  DB: D1Database;
  DISCORD_OWNER_ID?: string;
  MYFIT_ID?: string;
  MYFIT_PASSWORD?: string;
}

export type SyncFailure = MyfitErrorCode | "locked" | "not_configured" | "busy";

export type SyncOutcome = { ok: true; counts: SyncCounts; complete: boolean } | { ok: false; code: SyncFailure };

/** complete は、すべての授業の一覧を読めたか。false のときは提出済みの判定をしない。 */
export interface ScrapeResult {
  items: RawItem[];
  complete: boolean;
}

export type Scraper = (cred: MyfitCredentials) => Promise<ScrapeResult>;

/** 未設定またはプレースホルダのままなら null。 */
export function ownerId(env: SyncEnv): string | null {
  const id = env.DISCORD_OWNER_ID?.trim();
  return id && id !== "REPLACE_ME" ? id : null;
}

export async function runSync(env: SyncEnv, scrape: Scraper, now: number): Promise<SyncOutcome> {
  const owner = ownerId(env);
  if (!owner || !env.MYFIT_ID || !env.MYFIT_PASSWORD) return { ok: false, code: "not_configured" };
  if ((await db.getState(env.DB, LOCK_KEY)) === "1") return { ok: false, code: "locked" };

  const started = Number(await db.getState(env.DB, RUNNING_KEY));
  if (started && now - started < RUNNING_TTL_MS) return { ok: false, code: "busy" };
  await db.setState(env.DB, RUNNING_KEY, String(now));

  try {
    const { items, complete } = await scrape({ id: env.MYFIT_ID, password: env.MYFIT_PASSWORD });
    const counts = await db.applyMyfitSync(env.DB, owner, toSyncItems(items), now, complete);
    await db.setState(env.DB, LAST_RESULT_KEY, JSON.stringify({ at: now, ok: true, complete, ...counts }));
    return { ok: true, counts, complete };
  } catch (e) {
    const code: MyfitErrorCode = e instanceof MyfitError ? e.code : "unknown";
    if (LOCKING_CODES.includes(code)) await db.setState(env.DB, LOCK_KEY, "1");
    await db.setState(env.DB, LAST_RESULT_KEY, JSON.stringify({ at: now, ok: false, code }));
    if (!(e instanceof MyfitError)) console.error("myfit sync failed", (e as Error)?.name);
    return { ok: false, code };
  } finally {
    await db.deleteState(env.DB, RUNNING_KEY);
  }
}

/** キューに積む手動取り込みのメッセージ */
export interface ManualSyncMessage {
  type: "manual_sync";
  interactionToken: string;
  /** 取り込み後に本文として表示するもの。無ければ従来どおり取り込み結果だけを返す */
  then?: ListKind;
  /** then があるときの表示対象ユーザー */
  userId?: string;
  unlock?: never;
}

export type ListKind = "list" | "due";

// この時間内に完全な取り込みに成功していれば、list/due ではブラウザを起動しない(ブラウザの無料枠を節約)
export const FRESH_MS = 10 * 60 * 1000;

/** list/due 用の依存。テストで差し替えられるよう外から渡す */
export interface ListDeps {
  now: () => number;
  /** sync_state の myfit_last_result の生の値 */
  lastResult: () => Promise<string | null>;
  /** 本文(未完了一覧 / 締切3日以内)を作る */
  render: (kind: ListKind, userId: string) => Promise<string>;
}

/** 直近の取り込みが成功・完全で FRESH_MS 以内なら、その経過ミリ秒。そうでなければ null。 */
export function freshAge(raw: string | null, now: number): number | null {
  if (!raw) return null;
  try {
    const r = JSON.parse(raw) as { at?: unknown; ok?: unknown; complete?: unknown };
    if (r.ok !== true || r.complete !== true || typeof r.at !== "number") return null;
    const age = now - r.at;
    return age >= 0 && age < FRESH_MS ? age : null;
  } catch {
    return null;
  }
}

export function syncResultText(r: SyncOutcome): string {
  return r.ok ? `✅ ${describeSuccess(r.counts, r.complete)}` : `❌ ${describeFailure(r.code)}`;
}

/**
 * キューの 1 メッセージを処理する。結果で元の応答を差し替え、必ず ack する(自動再試行でログインし直さないため)。
 */
export async function processManualSync(
  msg: { body: ManualSyncMessage; ack(): void },
  run: () => Promise<SyncOutcome>,
  edit: (token: string, content: string) => Promise<unknown>,
  list?: ListDeps,
): Promise<void> {
  try {
    const { then, userId } = msg.body;
    const text = then && userId && list ? await listReply(then, userId, run, list) : syncResultText(await run());
    try {
      await edit(msg.body.interactionToken, truncateReply(text));
    } catch (e) {
      console.error("sync reply failed", (e as Error)?.name);
    }
  } catch (e) {
    console.error("manual sync failed", (e as Error)?.name);
  } finally {
    msg.ack();
  }
}

/** list/due 用の応答。直近の取り込みが新しければ省略し、失敗しても保存済みデータを表示する。 */
async function listReply(kind: ListKind, userId: string, run: () => Promise<SyncOutcome>, deps: ListDeps): Promise<string> {
  const age = freshAge(await deps.lastResult(), deps.now());
  if (age !== null) {
    const minutes = Math.max(1, Math.floor(age / 60_000));
    return `(${minutes}分前に取得したデータ)\n\n${await deps.render(kind, userId)}`;
  }
  const r = await run();
  const head = r.ok
    ? `🔄 myFIT から最新の情報を取得しました(新規 ${r.counts.added}件 / 更新 ${r.counts.updated}件 / 提出済み ${r.counts.completed}件)${
        r.complete ? "" : "\n※一部の授業を読み込めなかったため、提出済みの判定は行っていません"
      }`
    : `⚠️ myFIT から取得できなかったため、保存済みのデータを表示しています: ${describeFailure(r.code)}`;
  return `${head}\n\n${await deps.render(kind, userId)}`;
}

export async function unlock(d1: D1Database): Promise<void> {
  await db.deleteState(d1, LOCK_KEY);
}

const REREGISTER =
  "`npx wrangler secret put MYFIT_PASSWORD` でパスワードを登録し直してから、`/kadai sync unlock:true` で停止を解除してください。";

export function describeFailure(code: SyncFailure): string {
  switch (code) {
    case "bad_password":
      return `myFIT のパスワードが違うため自動取り込みを停止しました(アカウントのロックを避けるため再試行しません)。${REREGISTER}`;
    case "locked":
      return `前回のログイン失敗のため myFIT の自動取り込みを停止中です。原因を確認してから \`/kadai sync unlock:true\` で解除してください(パスワード誤りだった場合は先に \`npx wrangler secret put MYFIT_PASSWORD\` で登録し直してください)。`;
    case "mfa_required":
      return "Microsoft が追加の本人確認を要求したためログインできず、自動取り込みを停止しました。ブラウザで一度サインインして状況を確認してから `/kadai sync unlock:true` で解除してください。";
    case "blocked":
      return "Microsoft にサインインをブロックされたため、自動取り込みを停止しました。ブラウザで Microsoft アカウントの状態を確認してから `/kadai sync unlock:true` で解除してください。";
    case "timeout":
      return "myFIT へのログインまたは画面の読み込みがタイムアウトしました。時間をおいて `/kadai sync` を試してください。";
    case "layout_changed":
      return "myFIT の画面構成が変わった可能性があります。課題・テストの一覧を取得できませんでした。スクレイパーの修正が必要かもしれません。";
    case "not_configured":
      return "myFIT の取り込みが未設定です。シークレット `DISCORD_OWNER_ID` / `MYFIT_ID` / `MYFIT_PASSWORD` を登録してください。";
    case "busy":
      return "別の取り込みが実行中です。少し待ってから試してください。";
    default:
      return "myFIT の取り込み中に予期しないエラーが発生しました。";
  }
}

export function describeSuccess(c: SyncCounts, complete = true): string {
  const base = `myFIT の未提出: ${c.total}件(新規 ${c.added}件 / 更新 ${c.updated}件 / 提出済み ${c.completed}件)`;
  return complete ? base : `${base}\n※一部の授業を読み込めなかったため、提出済みの判定は行っていません`;
}
