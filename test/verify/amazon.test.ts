import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import {
  AMAZON_API,
  AMAZON_SCOPE,
  AMAZON_TOKEN_URL,
  verifyAmazon,
} from "../../src/verify/amazon.ts";
import { makeCtx, useServer } from "./helpers.ts";

const server = useServer();
const APP = "amzn1.devportal.mobileapp.abc123";
const BASE = `${AMAZON_API}/applications/${APP}`;
const ENV = {
  LAUNCHSET_AMAZON_CLIENT_ID: "amzn1.application-oa2-client.id",
  LAUNCHSET_AMAZON_CLIENT_SECRET: "s3cr3t-value",
};

interface Calls {
  tokenForms: URLSearchParams[];
  tokenContentType: (string | null)[];
  created: number;
  deleted: (string | null)[];
}

/**
 * Handlers for an Amazon app. `live`: the live version's versionCodes (undefined: never
 * live). `open`: the open edit, if any, with its status and versionCodes.
 */
function amazonHandlers(
  opts: {
    live?: number[];
    open?: { status?: string; apks: number[] };
    /** Body of GET /edits when no edit is open ("" or "{}"). */
    noEditBody?: string;
    createStatus?: number;
    listStatus?: number;
    deleteStatus?: number;
    etag?: string | null;
    tokenStatus?: number;
  } = {},
): Calls {
  const calls: Calls = { tokenForms: [], tokenContentType: [], created: 0, deleted: [] };
  const authed = (request: Request) => request.headers.get("authorization") === "Bearer amz-token";
  const deny = () => new HttpResponse(null, { status: 401 });
  const apks = (codes: number[]) =>
    codes.map((versionCode, i) => ({ versionCode, id: `apk-${i}`, name: `APK ${i}` }));
  let tempEdit = false;
  server.use(
    http.post(AMAZON_TOKEN_URL, async ({ request }) => {
      calls.tokenForms.push(new URLSearchParams(await request.text()));
      calls.tokenContentType.push(request.headers.get("content-type"));
      if (opts.tokenStatus) {
        return HttpResponse.json(
          { error: "invalid_client", error_description: "Client authentication failed" },
          { status: opts.tokenStatus },
        );
      }
      return HttpResponse.json({
        access_token: "amz-token",
        scope: AMAZON_SCOPE,
        token_type: "bearer",
        expires_in: 3600,
      });
    }),
    http.get(`${BASE}/edits`, ({ request }) => {
      if (!authed(request)) return deny();
      if (opts.open) return HttpResponse.json({ id: "open-1", status: opts.open.status });
      return new HttpResponse(opts.noEditBody ?? "", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
    http.get(`${BASE}/edits/previous`, ({ request }) => {
      if (!authed(request)) return deny();
      if (!opts.open || !opts.live) return new HttpResponse("", { status: 200 });
      return HttpResponse.json({ id: "live-1", status: "SUBMITTED" });
    }),
    http.post(`${BASE}/edits`, ({ request }) => {
      if (!authed(request)) return deny();
      calls.created++;
      if (opts.createStatus) {
        return HttpResponse.json({ message: "Precondition failed" }, { status: opts.createStatus });
      }
      tempEdit = true;
      return HttpResponse.json({ id: "temp-1", status: "IN_PROGRESS" }, { headers: { etag: "c" } });
    }),
    http.get(`${BASE}/edits/:edit/apks`, ({ request, params }) => {
      if (!authed(request)) return deny();
      if (opts.listStatus) {
        return HttpResponse.json({ message: "Internal error" }, { status: opts.listStatus });
      }
      if (params.edit === "open-1") return HttpResponse.json(apks(opts.open?.apks ?? []));
      if (params.edit === "live-1" || (params.edit === "temp-1" && tempEdit)) {
        return HttpResponse.json(apks(opts.live ?? []));
      }
      return new HttpResponse(null, { status: 404 });
    }),
    http.get(`${BASE}/edits/temp-1`, ({ request }) => {
      if (!authed(request)) return deny();
      const etag = opts.etag === undefined ? '"etag-1"' : opts.etag;
      return HttpResponse.json(
        { id: "temp-1", status: "IN_PROGRESS" },
        { headers: etag ? { etag } : {} },
      );
    }),
    http.delete(`${BASE}/edits/temp-1`, ({ request }) => {
      if (!authed(request)) return deny();
      calls.deleted.push(request.headers.get("if-match"));
      if (opts.deleteStatus) {
        return HttpResponse.json({ message: "Precondition failed" }, { status: opts.deleteStatus });
      }
      tempEdit = false;
      return new HttpResponse(null, { status: 204 });
    }),
  );
  return calls;
}

const check = (buildNumber: number | null, offset = 0) => ({
  appId: APP,
  version: "1.5.0",
  buildNumber,
  offset,
  target: "firetv",
});

describe("verifyAmazon", () => {
  it("opens an edit when none is open, reads the live versionCodes and deletes it", async () => {
    const calls = amazonHandlers({ live: [100, 250] });
    const result = await verifyAmazon(check(300), makeCtx(ENV));
    expect(result).toMatchObject({ alreadyPublished: false });
    expect(result.message).toContain("Amazon Appstore (amzn1.devportal.mobileapp.abc123)");
    expect(result.message).toContain("highest versionCode is 250");
    expect(calls.created).toBe(1);
    expect(calls.deleted).toEqual(['"etag-1"']);
    const form = calls.tokenForms[0];
    expect(calls.tokenContentType[0]).toContain("application/x-www-form-urlencoded");
    expect(form?.get("grant_type")).toBe("client_credentials");
    expect(form?.get("client_id")).toBe(ENV.LAUNCHSET_AMAZON_CLIENT_ID);
    expect(form?.get("client_secret")).toBe("s3cr3t-value");
    expect(form?.get("scope")).toBe("appstore::apps:readwrite");
  });

  it("treats an empty JSON object from GET edits as no open edit", async () => {
    const calls = amazonHandlers({ live: [10], noEditBody: "{}" });
    const result = await verifyAmazon(check(300), makeCtx(ENV));
    expect(result.alreadyPublished).toBe(false);
    expect(calls.created).toBe(1);
  });

  it("is already published when the live version has this versionCode", async () => {
    const calls = amazonHandlers({ live: [300] });
    const result = await verifyAmazon(check(300), makeCtx(ENV));
    expect(result).toMatchObject({ alreadyPublished: true });
    expect(result.message).toContain("versionCode 300 of version 1.5.0 is already uploaded");
    expect(calls.deleted).toHaveLength(1);
  });

  it("is not published for an app with no APKs yet", async () => {
    amazonHandlers({ live: [] });
    const result = await verifyAmazon(check(300), makeCtx(ENV));
    expect(result.message).toContain("no builds yet");
  });

  it("fails with an offset suggestion when the store is ahead", async () => {
    const calls = amazonHandlers({ live: [218_000_000] });
    await expect(verifyAmazon(check(217_000_000), makeCtx(ENV))).rejects.toThrow(
      /Amazon Appstore \(amzn1\.devportal\.mobileapp\.abc123\) already has versionCode 218000000.*buildNumber\.offset/,
    );
    expect(calls.deleted).toHaveLength(1);
  });

  it("uses an open draft edit without opening one, and doesn't count its APKs", async () => {
    const calls = amazonHandlers({ live: [100], open: { status: "IN_PROGRESS", apks: [300] } });
    const result = await verifyAmazon(check(300), makeCtx(ENV));
    expect(result.alreadyPublished).toBe(false);
    expect(result.message).toContain("highest versionCode is 100");
    expect(result.message).toContain("an edit is open (status IN_PROGRESS)");
    expect(result.message).toContain(
      "versionCode 300 is in the open draft edit but wasn't submitted",
    );
    expect(calls.created).toBe(0);
    expect(calls.deleted).toEqual([]);
  });

  it("doesn't let a higher versionCode in a draft edit stop the run", async () => {
    amazonHandlers({ live: [100], open: { status: "IN_PROGRESS", apks: [900] } });
    const result = await verifyAmazon(check(300), makeCtx(ENV));
    expect(result.alreadyPublished).toBe(false);
  });

  it("is already published when a submitted edit has this versionCode", async () => {
    const calls = amazonHandlers({ live: [100], open: { status: "SUBMITTED", apks: [300] } });
    const result = await verifyAmazon(check(300), makeCtx(ENV));
    expect(result.alreadyPublished).toBe(true);
    expect(calls.created).toBe(0);
  });

  it("is not published from an open edit of an app that was never live", async () => {
    amazonHandlers({ open: { status: "IN_PROGRESS", apks: [300] } });
    const result = await verifyAmazon(check(300), makeCtx(ENV));
    expect(result.alreadyPublished).toBe(false);
    expect(result.message).toContain("no builds yet");
  });

  it("explains a 412 when no edit can be opened", async () => {
    amazonHandlers({ createStatus: 412 });
    await expect(verifyAmazon(check(300), makeCtx(ENV))).rejects.toThrow(
      /HTTP 412 \(Precondition failed\).*in review/,
    );
  });

  it("fails when the edit it opened can't be deleted", async () => {
    const calls = amazonHandlers({ live: [100], deleteStatus: 412 });
    await expect(verifyAmazon(check(300), makeCtx(ENV))).rejects.toThrow(
      /deleting edit temp-1 failed with HTTP 412.*couldn't delete it/,
    );
    expect(calls.deleted).toHaveLength(1);
  });

  it("fails without an ETag to delete the edit with", async () => {
    const calls = amazonHandlers({ live: [100], etag: null });
    await expect(verifyAmazon(check(300), makeCtx(ENV))).rejects.toThrow(/no ETag header/);
    expect(calls.deleted).toEqual([]);
  });

  it("still deletes the edit when listing the APKs fails", async () => {
    const calls = amazonHandlers({ live: [100], listStatus: 500 });
    await expect(verifyAmazon(check(300), makeCtx(ENV))).rejects.toThrow(
      /listing APKs .* failed with HTTP 500 \(Internal error\)/,
    );
    expect(calls.deleted).toHaveLength(1);
  });

  it("names the missing credentials", async () => {
    await expect(
      verifyAmazon(check(300), makeCtx({ LAUNCHSET_AMAZON_CLIENT_ID: "id" })),
    ).rejects.toThrow(/needs the environment variable LAUNCHSET_AMAZON_CLIENT_SECRET \(/);
    await expect(verifyAmazon(check(300), makeCtx())).rejects.toThrow(
      /variables LAUNCHSET_AMAZON_CLIENT_ID and LAUNCHSET_AMAZON_CLIENT_SECRET/,
    );
  });

  it("reports a failed token exchange without the secret", async () => {
    amazonHandlers({ tokenStatus: 400 });
    const error = await verifyAmazon(check(300), makeCtx(ENV)).catch((e: Error) => e);
    expect(String(error)).toMatch(/HTTP 400 \(invalid_client: Client authentication failed\)/);
    expect(String(error)).not.toContain("s3cr3t-value");
  });

  it("refuses the eas strategy", async () => {
    await expect(verifyAmazon(check(null), makeCtx(ENV))).rejects.toThrow(/strategy is "eas"/);
  });
});
