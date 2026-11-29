import { spawn } from "node:child_process";

import { isWsl } from "./platform";

const LOOPBACK_HOSTS = new Set(["localhost", "[::1]"]);

/**
 * The URL a browser may be asked to open, or null. Only `https:`, or `http:`
 * on a loopback host (a local dev server), without credentials. The value
 * comes from the server, so a scheme such as `file:` or a handler-specific one
 * never reaches the OS URL handler, and the normalized form always starts with
 * its scheme: it can never be read as an option (`-…`) by `open`/`xdg-open`.
 */
export function browserUrl(value: string): string | null {
  if (value.startsWith("-")) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  const loopback = LOOPBACK_HOSTS.has(url.hostname) || /^127(\.\d{1,3}){3}$/.test(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return null;
  return url.href;
}

/**
 * Best-effort: open `url` in the user's browser. Never throws — the URL is
 * always printed too, for SSH sessions and headless machines. Anything
 * {@link browserUrl} refuses is only printed. Windows (and WSL, through
 * interop) uses rundll32's URL handler, which avoids cmd.exe's quoting rules
 * for `&` in query strings.
 */
export function openUrl(value: string): void {
  const url = browserUrl(value);
  if (!url) return;
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : isWsl()
          ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
          : ["xdg-open", [url]];
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // Printed URL is the fallback.
  }
}
