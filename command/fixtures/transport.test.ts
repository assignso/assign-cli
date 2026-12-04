import { describe, expect, test } from "bun:test";
import { decodeResponse, sdkResult, transportConfiguration } from "../src/transport.ts";
import { runCommand, writeStdout } from "../src/main.ts";
import { PassThrough, Readable } from "node:stream";

// Offline source extracted from ADR 0170's pinned Git revision, never ambient SDK.
const source = process.env.ASSIGN_TEST_SDK_SOURCE;
if (!source) throw new Error("Set ASSIGN_TEST_SDK_SOURCE to the pinned SDK export");
const sdk = await import(source + "/src/recovery.ts");
const { Configuration } = await import(source + "/src/runtime.ts");
const { ProjectsApi } = await import(source + "/src/apis/ProjectsApi.ts");
const { TasksApi } = await import(source + "/src/apis/TasksApi.ts");
const { iteratePages } = await import(source + "/src/pagination.ts");
const origin = "https://api.example.invalid";
function config(fetchApi: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>, maxAttempts = 1) {
  return transportConfiguration(sdk, { origin, fetchApi, accessToken: async () => "prepared-token", maxAttempts, timeoutMs: 1000 });
}

describe("pinned SDK transport", () => {
  test("generated authenticated read retains raw decimal revision", async () => {
    const api = new TasksApi(new Configuration(config(async (input, init) => {
      expect(String(input)).toStartWith(origin + "/api/v1/workspaces/w/tasks?");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer prepared-token");
      expect(init?.redirect).toBe("error");
      expect(init?.credentials).toBe("omit");
      return Response.json({ data: [{ revision: "9223372036854775807" }], next_cursor: null });
    })));
    const page = await sdkResult(() => api.listWorkspaceTasksRaw({ workspaceId: "w", limit: 100 }));
    expect(await decodeResponse((page as { raw: Response }).raw, 1000)).toEqual({ data: [{ revision: "9223372036854775807" }], next_cursor: null });
  });
  test.each([[401,3], [403,3], [409,5], [412,5], [429,1], [406,2], [415,2], [400,2], [500,1]])("HTTP %i maps exit %i without leaking body", async (status, exitCode) => {
    const api = new TasksApi(new Configuration(config(async () => new Response("secret", { status }))));
    try { await sdkResult(() => api.listWorkspaceTasksRaw({ workspaceId: "w" })); throw new Error("expected failure"); }
    catch (error) { expect(error).toMatchObject({ exitCode }); expect(String(error)).not.toContain("secret"); }
  });
  test("rejects cross-origin before credential dispatch and redirects", async () => {
    let calls = 0;
    const c = config(async () => { calls++; return new Response(null, { status: 302, headers: { Location: "https://other.invalid/" } }); });
    await expect(c.fetchApi("https://other.invalid/")).rejects.toThrow();
    expect(calls).toBe(0);
    await expect(c.fetchApi(origin)).rejects.toThrow();
    expect(calls).toBe(1);
    expect(() => transportConfiguration(sdk, { origin: "https://user:pass@api.invalid", accessToken: async () => "x" })).toThrow();
  });
  test("read attempts bounded; writes never replay without registry authority", async () => {
    let calls = 0;
    const c = config(async () => { calls++; return new Response(null, { status: 503 }); }, 2);
    const configuration = new Configuration(c);
    await (await configuration.fetchApi(origin)).body?.cancel();
    expect(calls).toBe(2);
    calls = 0;
    await (await configuration.fetchApi(origin, { method: "POST", headers: { "Idempotency-Key": "prepared-key-123456789" }, body: "{}" })).body?.cancel();
    expect(calls).toBe(1);
  });
  test("cancellation maps interruption", async () => {
    const controller = new AbortController(); controller.abort();
    await expect(sdkResult(async () => { throw new Error("unreachable"); }, controller.signal)).rejects.toMatchObject({ exitCode: 130 });
  });
  test("caller cancellation aborts the raw response body", async () => {
    const controller = new AbortController();
    const api = new TasksApi(new Configuration(config(async () =>
      new Response(new ReadableStream<Uint8Array>()))));
    const page = await api.listWorkspaceTasksRaw({ workspaceId: "w" }, { signal: controller.signal });
    const result = sdkResult(() => decodeResponse(page.raw, 1000), controller.signal);
    controller.abort();
    await expect(result).rejects.toMatchObject({ exitCode: 130 });
  });
  test("generated Milestone read preserves the exact identity and revision", async () => {
    const id = "0198ac5e-f9b7-7000-8000-000000000001";
    const row = {
      id, workspace_id: "0198ac5e-f9b7-7000-8000-000000000002",
      project_id: "0198ac5e-f9b7-7000-8000-000000000003",
      name: "Prepared", description: null, due_on: null, status: "active",
      revision: "9223372036854775807", created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z", archived_at: null,
    };
    const api = new ProjectsApi(new Configuration(config(async input => {
      expect(String(input)).toBe(origin + "/api/v1/milestones/" + id);
      return Response.json(row);
    })));
    const page = await api.getMilestoneRaw({ milestoneId: id });
    expect(await decodeResponse(page.raw, 1000)).toEqual(row);
  });
  test("explicit key-required replay retains body and key", async () => {
    const seen: unknown[] = [];
    const c = transportConfiguration(sdk, { origin, accessToken: async () => "prepared",
      timeoutMs: 1000, maxAttempts: 2, retryPolicy: () => "key-required",
      fetchApi: async (_url, init) => {
        const headers = new Headers(init?.headers);
        seen.push([headers.get("Idempotency-Key"), headers.get("If-Match"), init?.body]);
        return new Response(null, { status: 503 });
      },
    });
    const key = "prepared-key-123456789", etag = '"prepared-etag"';
    await c.fetchApi(origin, { method: "POST", headers: { "Idempotency-Key": key, "If-Match": etag }, body: "{}" });
    expect(seen).toEqual([[key, etag, "{}"], [key, etag, "{}"]]);
  });
  test("SDK cursors remain opaque and traversal is bounded", async () => {
    const cursors: unknown[] = [];
    await expect((async () => {
      for await (const _page of iteratePages(async (cursor: unknown) => {
        cursors.push(cursor); return { data: [], next_cursor: "opaque+/=" };
      }, { maxPages: 2 })) { /* consume */ }
    })()).rejects.toThrow();
    expect(cursors).toEqual([undefined, "opaque+/="]);
  });
});

test.each([[200,0], [403,3], [409,5], [429,1], [406,2], [415,2], [299,1]])("stream boundary HTTP %i exits %i", async (status, expected) => {
  const stdout = new PassThrough(), stderr = new PassThrough();
  let out = "", err = "";
  stdout.on("data", chunk => { out += chunk; }); stderr.on("data", chunk => { err += chunk; });
  const code = await runCommand(["read"], { stdin: Readable.from([]), stdout, stderr }, undefined, program => {
    program.command("read").action(async () => {
      const refusal = status === 406 ? 'not_acceptable' : status === 415 ? 'unsupported_media_type' : undefined;
      const body = refusal ? JSON.stringify({ status, code: refusal }) : status === 299 ? '{' : '{"revision":"9223372036854775807"}';
      const transport = config(async (input, init) => {
        expect(new URL(String(input)).pathname).toBe("/api/v1/workspaces/w/tasks");
        if (status === 406) expect(new Headers(init?.headers).get("Accept")).toBe("text/plain");
        return new Response(body, { status, headers: { "Assign-API-Version": "1" } });
      });
      const api = new TasksApi(new Configuration({
        ...transport, headers: status === 406 ? { Accept: "text/plain" } : undefined,
      }));
      const result = await sdkResult(async () => {
        const page = await api.listWorkspaceTasksRaw({ workspaceId: "w" });
        return decodeResponse(page.raw, 1000);
      });
      await writeStdout({ stdin: Readable.from([]), stdout, stderr }, JSON.stringify(result) + "\n");
    });
  });
  expect(code).toBe(expected);
  expect(out).toBe(expected === 0 ? '{"revision":"9223372036854775807"}\n' : "");
  expect(err.length > 0).toBe(expected !== 0);
});

test.each(['{"revision":9007199254740993}', '{"revision":1e30}', '{', '{"x":1e999}'])("rejects malformed or unsafe wire %s", async body => {
  await expect(decodeResponse(new Response(body), 1000)).rejects.toMatchObject({ exitCode: 1 });
});
test("safe numeric maximum, exact strings, bytes and fatal UTF-8", async () => {
  expect(await decodeResponse(new Response('{"id":"0198ac5e-f9b7-7000-8000-000000000001","revision":9007199254740991}'), 200)).toMatchObject({ revision: Number.MAX_SAFE_INTEGER });
  expect(await decodeResponse(new Response('"9007199254740993"'), 100)).toBe("9007199254740993");
  await expect(decodeResponse(new Response('"long"'), 2)).rejects.toThrow();
  await expect(decodeResponse(new Response(new Uint8Array([0xff])), 100)).rejects.toThrow();
});


test.each(['{"revision":9007199254740993}', '{"revision":1e30}', '{', '{"x":1e999}'])("unsafe success leaves stdout empty: %s", async body => {
  const stdout = new PassThrough(), stderr = new PassThrough();
  let out = "", err = "";
  stdout.on("data", chunk => { out += chunk; });
  stderr.on("data", chunk => { err += chunk; });
  const streams = { stdin: Readable.from([]), stdout, stderr };
  const code = await runCommand(["read"], streams, undefined, program => {
    program.command("read").action(async () => {
      const result = await decodeResponse(new Response(body), 1000);
      await writeStdout(streams, JSON.stringify(result) + "\n");
    });
  });
  expect(code).toBe(1);
  expect(out).toBe("");
  expect(err).toContain("Malformed or unsafe API response");
});

test("canonical Milestone identity and decimal revision retain wire spelling", async () => {
  const body = '{"id":"0198ac5e-f9b7-7000-8000-000000000001","revision":"9007199254740993"}';
  expect(JSON.stringify(await decodeResponse(new Response(body), 1000))).toBe(body);
});
