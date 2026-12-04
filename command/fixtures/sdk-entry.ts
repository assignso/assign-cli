// This entry is compiled only by the pinned SDK fixture staging command.
import { Configuration } from "@assignso/sdk/dist/esm/runtime.js";
import { createRecoveryFetch } from "@assignso/sdk/dist/esm/recovery.js";
import { TasksApi, ListWorkspaceTasksStateEnum } from "@assignso/sdk/dist/esm/lazy/TasksApi/listWorkspaceTasks.js";
import { CommandFailure } from "../src/main.ts";
import { runFixture } from "./entry.ts";
import { fixtureToken } from "./transport.ts";
import { decodeResponse, sdkResult, transportConfiguration } from "../src/transport.ts";

process.exitCode = await runFixture(async (fetchApi, origin, workspaceId, code) => {
  const transport = transportConfiguration({ createRecoveryFetch }, {
    origin, accessToken: async () => fixtureToken, fetchApi, timeoutMs: 1000, maxAttempts: 1,
  });
  const api = new TasksApi(new Configuration({ ...transport, headers: { Accept: "application/json" } }));
  const page = await sdkResult(() => api.listWorkspaceTasksRaw({
    workspaceId, code, includeArchived: true, limit: 100, state: ListWorkspaceTasksStateEnum.All,
  }));
  const malformed = "Task resource representation is incomplete or exceeds its limit";
  const mediaType = page.raw.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (page.raw.status !== 200 || mediaType !== "application/json") {
    void page.raw.body?.cancel().catch(() => {});
    throw new CommandFailure(malformed, 1);
  }
  try {
    // Preserve the wire revision until the Task fixture validates the result.
    return await decodeResponse(page.raw, 1024 * 1024);
  } catch {
    throw new CommandFailure(malformed, 1);
  }
});
