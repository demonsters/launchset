/**
 * Google Play check (spec 7.3): open an edit, list bundles and APKs, take the max
 * `versionCode`, delete the edit. Auth: OAuth 2 JWT bearer grant with a service account.
 *
 * Play doesn't report `versionName` per bundle, so "this exact build exists" means the
 * `versionCode` exists.
 *
 * With `tracks` (`store.tracks`), the store-ahead check only counts the versionCodes in the
 * releases of those tracks. Several apps can share one package on different tracks (a phone
 * app on `internal`, its Android TV app on `tv:internal`), each numbering its own builds; Play
 * only needs a versionCode to be unique in the package. So "this exact build exists" still
 * looks at every bundle and APK of the package.
 */

import { importPKCS8, SignJWT } from "jose";
import { decodeSecret, errorDetail, missingEnv, paren, readJson, send } from "./http.ts";
import { decideStore, requireBuildNumber } from "./store.ts";
import { type StoreCheck, type VerifyContext, VerifyError, type VerifyResult } from "./types.ts";

export const PLAY_ENV = "LAUNCHSET_PLAY_SERVICE_ACCOUNT_JSON";
export const PLAY_SCOPE = "https://www.googleapis.com/auth/androidpublisher";
export const PLAY_API = "https://androidpublisher.googleapis.com/androidpublisher/v3";
const DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token";
const API = "Google Play";

export interface PlayCheck extends StoreCheck {
  packageName: string;
  /** The tracks the target releases to; only their versionCodes count as "store ahead". */
  tracks?: string[];
}

interface TracksResponse {
  tracks?: { track?: unknown; releases?: { versionCodes?: unknown }[] }[];
}

interface ServiceAccount {
  client_email: string;
  private_key: string;
  private_key_id?: string;
  token_uri: string;
}

/** Read and validate the service account from `LAUNCHSET_PLAY_SERVICE_ACCOUNT_JSON`. */
export function readServiceAccount(env: VerifyContext["env"]): ServiceAccount {
  const missing = missingEnv(env, [PLAY_ENV]);
  if (missing.length > 0) {
    throw new VerifyError(
      `Google Play verification needs the environment variable ${PLAY_ENV} (the service account JSON key, raw or base64-encoded). Set it from a repository secret in the verify step.`,
    );
  }
  const text = decodeSecret(env[PLAY_ENV] ?? "", (t) => t.startsWith("{"));
  let json: Record<string, unknown> | undefined;
  if (text) {
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // The parser's message would quote the secret; report without it below.
    }
  }
  if (!json || typeof json !== "object") {
    throw new VerifyError(
      `${PLAY_ENV} isn't valid JSON or base64-encoded JSON. Paste the whole service account key file (from Google Cloud → IAM → Service accounts → Keys) into the secret.`,
    );
  }
  const missingFields = ["client_email", "private_key"].filter(
    (key) => typeof json[key] !== "string" || !json[key],
  );
  if (missingFields.length > 0) {
    throw new VerifyError(
      `${PLAY_ENV} is missing ${missingFields.join(" and ")}. Use a service account key file of type "service_account" (JSON key), not an OAuth client file.`,
    );
  }
  return {
    client_email: json.client_email as string,
    private_key: json.private_key as string,
    private_key_id: typeof json.private_key_id === "string" ? json.private_key_id : undefined,
    token_uri:
      typeof json.token_uri === "string" && json.token_uri ? json.token_uri : DEFAULT_TOKEN_URI,
  };
}

/** Exchange a signed RS256 assertion for an access token (JWT bearer grant). */
export async function getPlayAccessToken(
  account: ServiceAccount,
  ctx: VerifyContext,
): Promise<string> {
  let key: Awaited<ReturnType<typeof importPKCS8>>;
  try {
    key = await importPKCS8(account.private_key, "RS256");
  } catch (error) {
    throw new VerifyError(
      `The private_key in ${PLAY_ENV} isn't a valid PKCS#8 RSA key (${(error as Error).message}). Download a new JSON key for the service account.`,
    );
  }
  const now = Math.floor((ctx.now?.() ?? new Date()).getTime() / 1000);
  const assertion = await new SignJWT({ scope: PLAY_SCOPE })
    .setProtectedHeader({
      alg: "RS256",
      typ: "JWT",
      ...(account.private_key_id ? { kid: account.private_key_id } : {}),
    })
    .setIssuer(account.client_email)
    .setAudience(account.token_uri)
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(key);

  const response = await send(ctx, `${API} token exchange`, account.token_uri, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }).toString(),
  });
  if (!response.ok) {
    throw new VerifyError(
      `${API}: the token exchange at ${account.token_uri} failed with HTTP ${response.status}${paren(await errorDetail(response))}. Check that the service account key in ${PLAY_ENV} is current and not deleted or disabled.`,
    );
  }
  const body = await readJson<{ access_token?: unknown }>(
    response,
    `${API} token exchange`,
    account.token_uri,
  );
  if (typeof body.access_token !== "string" || !body.access_token) {
    throw new VerifyError(
      `${API}: the token exchange at ${account.token_uri} answered without an access_token. Try again; if it persists, create a new service account key.`,
    );
  }
  return body.access_token;
}

function playHint(status: number, packageName: string): string {
  if (status === 401 || status === 403) {
    return ` Check that the service account has access to ${packageName} in Play Console (Users and permissions) and that the Google Play Android Developer API is enabled in its Google Cloud project.`;
  }
  if (status === 404) {
    return ` Check the package name (store.packageName) and that the app exists in Play Console with at least one upload (the API can't see apps that were never uploaded by hand).`;
  }
  return "";
}

/** Google Play check for one app (spec 7.3). */
export async function verifyPlay(check: PlayCheck, ctx: VerifyContext): Promise<VerifyResult> {
  const tracks = check.tracks?.length ? [...new Set(check.tracks)] : undefined;
  const store = tracks
    ? `Google Play (${check.packageName}, ${tracks.length > 1 ? "tracks" : "track"} ${tracks.join(", ")})`
    : `Google Play (${check.packageName})`;
  const ours = requireBuildNumber(check, store);
  const account = readServiceAccount(ctx.env);
  const token = await getPlayAccessToken(account, ctx);
  const auth = { authorization: `Bearer ${token}`, accept: "application/json" };
  const base = `${PLAY_API}/applications/${encodeURIComponent(check.packageName)}`;

  const call = async <T>(what: string, url: string, init: RequestInit = {}): Promise<T> => {
    const response = await send(ctx, API, url, { ...init, headers: auth });
    if (!response.ok) {
      throw new VerifyError(
        `${API}: ${what} (${init.method ?? "GET"} ${url}) failed with HTTP ${response.status}${paren(await errorDetail(response))}.${playHint(response.status, check.packageName)}`,
      );
    }
    return readJson<T>(response, API, url);
  };

  const edit = await call<{ id?: unknown }>("opening an edit", `${base}/edits`, {
    method: "POST",
  });
  if (typeof edit.id !== "string" || !edit.id) {
    throw new VerifyError(`${API}: opening an edit for ${check.packageName} returned no edit id.`);
  }
  const editUrl = `${base}/edits/${encodeURIComponent(edit.id)}`;

  let uploaded: string[];
  let releases: TrackReleases[] | undefined;
  let deleteWarning: string | undefined;
  try {
    // allSettled: every request finishes before the edit is deleted, even if one fails.
    const [bundlesResult, apksResult, tracksResult] = await Promise.allSettled([
      call<{ bundles?: { versionCode?: unknown }[] }>("listing bundles", `${editUrl}/bundles`),
      call<{ apks?: { versionCode?: unknown }[] }>("listing APKs", `${editUrl}/apks`),
      tracks
        ? call<TracksResponse>("listing tracks", `${editUrl}/tracks`)
        : Promise.resolve(undefined),
    ]);
    if (bundlesResult.status === "rejected") throw bundlesResult.reason;
    if (apksResult.status === "rejected") throw apksResult.reason;
    if (tracksResult.status === "rejected") throw tracksResult.reason;
    const bundles = bundlesResult.value;
    const apks = apksResult.value;
    uploaded = versionCodes(
      [...(bundles.bundles ?? []), ...(apks.apks ?? [])].map((e) => e.versionCode),
    );
    if (tracks) releases = readTracks(tracksResult.value ?? {}, tracks, check.packageName);
  } finally {
    deleteWarning = await deleteEdit(ctx, editUrl, auth);
  }

  const exact = uploaded.some((n) => Number(n) === ours);
  const notes: string[] = [];
  let onTracks: string[] | undefined;
  if (tracks && releases) {
    const listed = tracks.join(", ");
    onTracks = releases.filter((r) => tracks.includes(r.track)).flatMap((r) => r.codes);
    if (exact && !onTracks.some((n) => Number(n) === ours)) {
      const elsewhere = releases
        .filter((r) => !tracks.includes(r.track) && r.codes.some((n) => Number(n) === ours))
        .map((r) => r.track);
      if (elsewhere.length > 0) {
        // Not this target's release (as far as store.tracks says): skipping the upload would
        // mark a build as shipped that was never uploaded.
        throw new VerifyError(
          `${store}: versionCode ${ours} is already used by a release on ${elsewhere.join(", ")}, which store.tracks doesn't list. If that is this target's own build (promoted to another track), add the track to store.tracks. Otherwise another app of this package took the number: give the apps separate ranges with buildNumber.offset.`,
        );
      }
      notes.push(
        `it isn't in a current release of ${listed}: a newer release replaced it, or it was never released`,
      );
    }
    const highestOverall = highest(uploaded);
    if (highestOverall !== undefined && highestOverall > (highest(onTracks) ?? 0)) {
      notes.push(`only ${listed} count; the package's highest versionCode is ${highestOverall}`);
    }
  }
  if (deleteWarning) notes.push(deleteWarning);

  return decideStore(check, ours, {
    store,
    unit: "versionCode",
    numbers: onTracks ?? uploaded,
    exact,
    notes,
  });
}

/** The versionCodes of a list, as strings; entries without one are left out. */
function versionCodes(values: unknown[]): string[] {
  return values.filter((code) => typeof code === "number" || typeof code === "string").map(String);
}

function highest(numbers: string[]): number | undefined {
  const values = numbers.map(Number).filter(Number.isSafeInteger);
  return values.length > 0 ? Math.max(...values) : undefined;
}

interface TrackReleases {
  track: string;
  /** The versionCodes of the track's current releases (any status). */
  codes: string[];
}

/**
 * Every track of the app with the versionCodes of its current releases. A wanted track that
 * the app doesn't have is an error that names the tracks it does have: a typo must not turn
 * the check into "no builds yet".
 */
function readTracks(
  response: TracksResponse,
  wanted: string[],
  packageName: string,
): TrackReleases[] {
  const all = (response.tracks ?? []).flatMap((t) =>
    typeof t.track === "string"
      ? [
          {
            track: t.track,
            codes: (Array.isArray(t.releases) ? t.releases : []).flatMap((r) =>
              versionCodes(Array.isArray(r?.versionCodes) ? r.versionCodes : []),
            ),
          },
        ]
      : [],
  );
  const missing = wanted.filter((name) => !all.some((t) => t.track === name));
  if (missing.length > 0) {
    const names = all.map((t) => t.track);
    throw new VerifyError(
      `${API}: ${packageName} has no track ${missing.map((m) => `"${m}"`).join(" or ")} (store.tracks in the launchset config). Its tracks: ${names.length > 0 ? names.join(", ") : "none"}. Use the names as listed; form-factor tracks carry a prefix, like "tv:internal" or "wear:production".`,
    );
  }
  return all;
}

/** Delete the edit. A failure is only a warning: edits expire on their own. */
async function deleteEdit(
  ctx: VerifyContext,
  editUrl: string,
  headers: Record<string, string>,
): Promise<string | undefined> {
  try {
    const response = await send(ctx, API, editUrl, { method: "DELETE", headers });
    if (response.ok) return undefined;
    return `warning: deleting the temporary edit failed with HTTP ${response.status}${paren(await errorDetail(response))}; it expires on its own`;
  } catch (error) {
    return `warning: deleting the temporary edit failed (${(error as Error).message}); it expires on its own`;
  }
}
