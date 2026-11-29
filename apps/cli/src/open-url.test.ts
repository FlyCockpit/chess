import { beforeEach, describe, expect, it, vi } from "vitest";

const spawn = vi.hoisted(() =>
  vi.fn((_command: string, _args: string[], _options: unknown) => ({
    on: vi.fn(),
    unref: vi.fn(),
  })),
);
vi.mock("node:child_process", () => ({ spawn }));

const { browserUrl, openUrl } = await import("./open-url");

beforeEach(() => spawn.mockClear());

describe("browserUrl", () => {
  it.each([
    ["https://chess.example.test/device?user_code=ABCD-EFGH&x=1"],
    ["http://localhost:3000/device"],
    ["http://127.0.0.1:5173/device"],
    ["http://[::1]:3000/device"],
  ])("accepts %s", (value) => {
    expect(browserUrl(value)).toBe(new URL(value).href);
  });

  it.each([
    ["http://chess.example.test/device"],
    ["http://localhost.evil.test/device"],
    ["http://127.0.0.1.evil.test/"],
    ["file:///etc/passwd"],
    ["javascript:alert(1)"],
    ["ms-settings:"],
    ["smb://host/share"],
    ["-a Calculator"],
    ["--help"],
    ["https://user:pass@chess.example.test/"],
    ["not a url"],
    [""],
  ])("refuses %s", (value) => {
    expect(browserUrl(value)).toBeNull();
  });
});

describe("openUrl", () => {
  it("never hands a refused value to the OS URL handler", () => {
    for (const value of ["-a Calculator", "file:///etc/passwd", "http://chess.example.test/"])
      openUrl(value);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("opens an accepted URL by its normalized form", () => {
    openUrl("https://chess.example.test/device");
    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn.mock.calls[0]?.[1].at(-1)).toBe("https://chess.example.test/device");
  });
});
