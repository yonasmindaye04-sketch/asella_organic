/**
 * frontend/tests/services/affiliateLogin.test.ts
 * Asella Organic — one name and one password, two doors (ASE-2026-019)
 *
 * The affiliate portal has its own login. The staff login refuses an
 * affiliate account and says so when the password was right; the client
 * then signs the affiliate in at the portal door instead.
 *
 * The staff member only ever types one name and one password - the
 * client picks the door.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { auth } from "../../src/services/api";

const fetchMock = vi.fn();

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as unknown as Response;
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  sessionStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the login picks the right door", () => {
  it("signs a staff member in at the staff door and stops there", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        success: true,
        data: { token: "staff-token", refreshToken: "staff-refresh", user: { role: "admin" } },
      }),
    );

    const res = await auth.login("admin", "secret");

    expect(res.success).toBe(true);
    expect(res.data?.user?.role).toBe("admin");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toContain("/api/auth/login");
    expect(sessionStorage.getItem("asella_access_token")).toBe("staff-token");
  });

  it("sends an affiliate account on to the affiliate door", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(403, {
          success: false,
          error: "This is an affiliate account. Sign in at the affiliate portal.",
          code: "AFFILIATE_ACCOUNT",
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          success: true,
          data: { token: "affiliate-token", refreshToken: "affiliate-refresh", user: { role: "affiliate" } },
        }),
      );

    const res = await auth.login("affiliate", "secret");

    expect(res.success).toBe(true);
    expect(res.data?.user?.role).toBe("affiliate");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toContain("/api/auth/login");
    expect(fetchMock.mock.calls[1][0]).toContain("/api/affiliate/login");
    expect(sessionStorage.getItem("asella_access_token")).toBe("affiliate-token");
  });

  it("does not try the affiliate door for a plain failure", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(401, { success: false, error: "Invalid credentials" }),
    );

    const res = await auth.login("somebody", "wrong");

    expect(res.success).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem("asella_access_token")).toBeNull();
  });

  it("does not try the affiliate door for a validation failure", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(422, { success: false, error: "Username and password are required." }),
    );

    const res = await auth.login("", "");

    expect(res.success).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
