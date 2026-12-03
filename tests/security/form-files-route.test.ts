// The internal form file route (src/app/api/form-files/[fileId]/route.ts), with the session and the form service replaced
// by test doubles: refused before anything is read without a session, the same 404 for anything not visible, and a
// private, sandboxed attachment otherwise. Who may see which file is tested against the database in
// tests/db/internal-forms-service.test.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ current: null as null | { permissions: Set<string> } }));
const calls = vi.hoisted(() => ({ reads: [] as string[], result: null as null | Error | { name: string; mimeType: string; bytes: Uint8Array } }));

vi.mock("@/lib/auth/server-session", () => ({ getCurrentAuth: async () => auth.current }));
vi.mock("@/lib/recruitment/runtime", () => ({ recruitmentDeps: () => ({}) }));
vi.mock("@/lib/forms/internal", () => ({
  readFormFile: async (_deps: unknown, _ctx: unknown, id: string) => {
    calls.reads.push(id);
    if (calls.result instanceof Error) throw calls.result;
    return calls.result;
  },
}));

const { notFound } = await import("@/lib/recruitment/errors");
const { GET } = await import("@/app/api/form-files/[fileId]/route");
const call = (fileId: string) => GET(new Request(`http://localhost/api/form-files/${fileId}`), { params: Promise.resolve({ fileId }) } as never);
const ID = "3f2b8c1e-1d2a-4c5b-9e8f-0a1b2c3d4e5f";

describe("form file route", () => {
  beforeEach(() => {
    auth.current = null;
    calls.reads = [];
    calls.result = null;
  });

  it("answers 401 without a session and reads nothing", async () => {
    expect((await call(ID)).status).toBe(401);
    expect(calls.reads).toEqual([]);
  });

  it("answers 404 for a file the person may not see, the same as a missing one", async () => {
    auth.current = { permissions: new Set(["self:form"]) };
    calls.result = notFound("That file");
    const res = await call(ID);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toMatch(/That file/);
  });

  it("sends the file as a private, sandboxed attachment", async () => {
    auth.current = { permissions: new Set(["self:form"]) };
    calls.result = { name: "shelf \"1\".jpg", mimeType: "image/jpeg", bytes: new Uint8Array([1, 2, 3]) };
    const res = await call(ID);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="shelf _1_.jpg"/);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(calls.reads).toEqual([ID]);
  });
});
