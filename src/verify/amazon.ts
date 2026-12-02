/**
 * Amazon Appstore check (spec 7.3): read the versionCodes of the live version and of the
 * open edit with the App Submission API v1. Auth: OAuth 2 client credentials of a security
 * profile attached to the App Submission API.
 *
 * Amazon allows one open edit per app, and its edits don't expire. So the check reads the
 * open edit when there is one (and the live version through `edits/previous`), and only
 * opens an edit of its own when there is none, deleting it again before it returns: an
 * edit left behind would make the upload step's "create edit" fail.
 *
 * An APK counts as published when it's in the live version or in an edit that was
 * submitted. One in an open draft edit doesn't: it was uploaded but never submitted.
 */

import { errorDetail, missingEnv, paren, readJson, send } from "./http.ts";
import { decideStore, requireBuildNumber } from "./store.ts";
import { type StoreCheck, type VerifyContext, VerifyError, type VerifyResult } from "./types.ts";

export const AMAZON_CLIENT_ID_ENV = "LAUNCHSET_AMAZON_CLIENT_ID";
export const AMAZON_CLIENT_SECRET_ENV = "LAUNCHSET_AMAZON_CLIENT_SECRET";
export const AMAZON_TOKEN_URL = "https://api.amazon.com/auth/o2/token";
export const AMAZON_SCOPE = "appstore::apps:readwrite";
export const AMAZON_API = "https://developer.amazon.com/api/appstore/v1";
const API = "Amazon Appstore";

/** Edit statuses that mean "submitted": its APKs count as published. */
const SUBMITTED = new Set(["SUBMITTED"]);

export interface AmazonCheck extends StoreCheck {
  /** The App ID (`amzn1.devportal.mobileapp.…`) or the package name. */
  appId: string;
}

interface Edit {
  id: string;
  status?: string;
}

/** Exchange the security profile's client credentials for an access token. */
export async function getAmazonAccessToken(ctx: VerifyContext): Promise<string> {
  const missing = missingEnv(ctx.env, [AMAZON_CLIENT_ID_ENV, AMAZON_CLIENT_SECRET_ENV]);
  if (missing.length > 0) {
    throw new VerifyError(
      `Amazon Appstore verification needs the environment variable${missing.length > 1 ? "s" : ""} ${missing.join(" and ")} (the client ID and client secret of a security profile attached to the App Submission API). Set them from repository secrets in the verify step.`,
    );
  }
  const response = await send(ctx, `${API} token exchange`, AMAZON_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: ctx.env[AMAZON_CLIENT_ID_ENV]?.trim() ?? "",
      client_secret: ctx.env[AMAZON_CLIENT_SECRET_ENV]?.trim() ?? "",
      scope: AMAZON_SCOPE,
    }).toString(),
  });
  if (!response.ok) {
    throw new VerifyError(
      `${API}: the token exchange at ${AMAZON_TOKEN_URL} failed with HTTP ${response.status}${paren(await errorDetail(response))}. Check ${AMAZON_CLIENT_ID_ENV} and ${AMAZON_CLIENT_SECRET_ENV}, and that the security profile is attached to the App Submission API (Developer Console → Settings → API Access).`,
    );
  }
  const body = await readJson<{ access_token?: unknown }>(
    response,
    `${API} token exchange`,
    AMAZON_TOKEN_URL,
  );
  if (typeof body.access_token !== "string" || !body.access_token) {
    throw new VerifyError(
      `${API}: the token exchange at ${AMAZON_TOKEN_URL} answered without an access_token. Try again; if it persists, create a new client secret for the security profile.`,
    );
  }
  return body.access_token;
}

function amazonHint(status: number, appId: string): string {
  if (status === 401 || status === 403) {
    return ` Check that the security profile is attached to the App Submission API and belongs to the developer account that owns ${appId}.`;
  }
  if (status === 404) {
    return ` Check the app id (amazon.appId, else store.packageName: the App ID from the Developer Console or the package name) and that the app exists in the Amazon Developer Console.`;
  }
  return "";
}

/** Amazon Appstore check for one app (spec 7.3). */
export async function verifyAmazon(check: AmazonCheck, ctx: VerifyContext): Promise<VerifyResult> {
  const store = `Amazon Appstore (${check.appId})`;
  const ours = requireBuildNumber(check, store);
  const token = await getAmazonAccessToken(ctx);
  const auth = { authorization: `Bearer ${token}`, accept: "application/json" };
  const base = `${AMAZON_API}/applications/${encodeURIComponent(check.appId)}`;

  const request = async (what: string, url: string, init: RequestInit = {}) => {
    const response = await send(ctx, API, url, { ...init, headers: { ...auth, ...init.headers } });
    if (!response.ok) {
      throw new VerifyError(
        `${API}: ${what} (${init.method ?? "GET"} ${url}) failed with HTTP ${response.status}${paren(await errorDetail(response))}.${amazonHint(response.status, check.appId)}`,
      );
    }
    return response;
  };
  /** An edit from a response that may be empty ("no such edit"). */
  const readEdit = async (what: string, url: string): Promise<Edit | undefined> => {
    const response = await request(what, url);
    const text = (await response.text()).trim();
    if (!text) return undefined;
    let body: { id?: unknown; status?: unknown };
    try {
      body = JSON.parse(text) as typeof body;
    } catch {
      throw new VerifyError(
        `${API}: ${url} answered ${response.status} with a body that isn't valid JSON. The API may be down or a proxy may be in the way; try again later.`,
      );
    }
    if (typeof body?.id !== "string" || !body.id) return undefined;
    return { id: body.id, ...(typeof body.status === "string" ? { status: body.status } : {}) };
  };
  const listApks = async (edit: string): Promise<string[]> => {
    const url = `${base}/edits/${encodeURIComponent(edit)}/apks`;
    const response = await request("listing APKs", url);
    const body = await readJson<unknown>(response, API, url);
    if (!Array.isArray(body)) {
      throw new VerifyError(
        `${API}: listing APKs (GET ${url}) didn't answer with a list. The API may have changed; please report this.`,
      );
    }
    return versionCodes(body.map((apk) => (apk as { versionCode?: unknown })?.versionCode));
  };

  const notes: string[] = [];
  const active = await readEdit("reading the open edit", `${base}/edits`);
  let published: string[];
  let draft: string[] = [];

  if (active) {
    const submitted = SUBMITTED.has(active.status ?? "");
    const inEdit = await listApks(active.id);
    let live: string[] = [];
    const previous = await readEdit("reading the live version", `${base}/edits/previous`);
    if (previous) live = await listApks(previous.id);
    published = submitted ? [...live, ...inEdit] : live;
    if (!submitted) {
      draft = inEdit;
      notes.push(
        `an edit is open${active.status ? ` (status ${active.status})` : ""}; its APKs don't count until it is submitted`,
      );
    }
  } else {
    // No open edit: open one (a copy of the live version), read it, delete it.
    const created = await createEdit(ctx, base, auth, check.appId);
    try {
      published = await listApks(created);
    } finally {
      await deleteEdit(ctx, base, created, auth, check.appId);
    }
  }

  const exact = published.some((n) => Number(n) === ours);
  if (!exact && draft.some((n) => Number(n) === ours)) {
    notes.push(
      `versionCode ${ours} is in the open draft edit but wasn't submitted: the upload step must submit that edit, or delete it first (fastlane amazon_appstore: overwrite_upload: true)`,
    );
  }
  return decideStore(check, ours, { store, unit: "versionCode", numbers: published, exact, notes });
}

async function createEdit(
  ctx: VerifyContext,
  base: string,
  auth: Record<string, string>,
  appId: string,
): Promise<string> {
  const url = `${base}/edits`;
  const response = await send(ctx, API, url, { method: "POST", headers: auth });
  if (response.status === 412) {
    throw new VerifyError(
      `${API}: ${appId} has no open edit and Amazon won't open one (HTTP 412${paren(await errorDetail(response))}), usually because a version is in review. launchset can't see the build in review, so it can't tell whether this run's build was submitted. Re-run when the review is done, or cancel the submission in the Developer Console.`,
    );
  }
  if (!response.ok) {
    throw new VerifyError(
      `${API}: opening an edit (POST ${url}) failed with HTTP ${response.status}${paren(await errorDetail(response))}.${amazonHint(response.status, appId)}`,
    );
  }
  const body = await readJson<{ id?: unknown }>(response, API, url);
  if (typeof body.id !== "string" || !body.id) {
    throw new VerifyError(`${API}: opening an edit for ${appId} returned no edit id.`);
  }
  return body.id;
}

/**
 * Delete the edit this check opened. Unlike Play's, Amazon's edits don't expire, and an
 * app can have only one, so a failure is an error: the upload step couldn't open its own.
 */
async function deleteEdit(
  ctx: VerifyContext,
  base: string,
  edit: string,
  auth: Record<string, string>,
  appId: string,
): Promise<void> {
  const url = `${base}/edits/${encodeURIComponent(edit)}`;
  const fail = (reason: string, cause?: unknown) =>
    new VerifyError(
      `${API}: ${reason}. launchset opened edit ${edit} of ${appId} to read the live version and couldn't delete it: delete the upcoming version in the Amazon Developer Console (or let the upload step replace it with fastlane amazon_appstore's overwrite_upload: true), else the upload can't open an edit.`,
      cause === undefined ? undefined : { cause },
    );
  const attempt = async (method: string, headers: Record<string, string>) => {
    try {
      return await send(ctx, API, url, { method, headers });
    } catch (error) {
      throw fail((error as Error).message.replace(/^Amazon Appstore: /, ""), error);
    }
  };
  // DELETE needs the edit's ETag (If-Match), which a GET of the edit returns.
  const got = await attempt("GET", auth);
  const etag = got.headers.get("etag");
  if (!got.ok) throw fail(`reading edit ${edit} for its ETag failed with HTTP ${got.status}`);
  if (!etag) throw fail(`reading edit ${edit} returned no ETag header`);
  const response = await attempt("DELETE", { ...auth, "if-match": etag });
  if (!response.ok) {
    throw fail(
      `deleting edit ${edit} failed with HTTP ${response.status}${paren(await errorDetail(response))}`,
    );
  }
}

/** The versionCodes of a list, as strings; entries without one are left out. */
function versionCodes(values: unknown[]): string[] {
  return values.filter((code) => typeof code === "number" || typeof code === "string").map(String);
}
