import { useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SecretReveal } from "./secret-reveal";

const { buttons, writeText, toastError } = vi.hoisted(() => ({
  buttons: new Map<string, () => void | Promise<void>>(),
  writeText: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, useState: vi.fn(actual.useState) };
});

vi.mock("@cockpit-chess/ui/components/button", () => ({
  Button: ({
    "aria-label": label,
    onClick,
  }: {
    "aria-label": string;
    onClick: () => void | Promise<void>;
  }) => {
    buttons.set(label, onClick);
    return <button type="button" aria-label={label} />;
  },
}));

vi.mock("@cockpit-chess/ui/components/sileo", () => ({
  toast: { error: toastError },
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { label: string }) => (options ? `${key} ${options.label}` : key),
  }),
}));

const mask = "••••••••";

beforeEach(() => {
  buttons.clear();
  writeText.mockReset().mockResolvedValue(undefined);
  toastError.mockClear();
  vi.useFakeTimers();
  vi.stubGlobal("navigator", { clipboard: { writeText } });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function click(label: string) {
  const handler = buttons.get(label);
  if (!handler) throw new Error(`Missing button: ${label}`);
  return handler();
}

describe("SecretReveal", () => {
  it.each([
    { value: "fixture-key", display: mask },
    { value: "https://example.test/reset?token=fixture", display: mask },
    { value: "fixture-code-1\nfixture-code-2", multiline: true, display: `${mask}\n${mask}` },
    { value: "Install fixture-token", secretPart: "fixture-token", display: `Install ${mask}` },
  ])(
    "masks the issued value, copies it verbatim and toggles visibility",
    async ({ display, ...props }) => {
      const onCopied = vi.fn();
      const render = () => {
        buttons.clear();
        return renderToStaticMarkup(
          <SecretReveal {...props} label="fixture" copyLabel="Copy" onCopied={onCopied} />,
        );
      };

      const initial = render();
      const secrets = props.secretPart ? [props.secretPart] : props.value.split("\n");
      expect(initial).toContain(display);
      for (const secret of secrets) expect(initial).not.toContain(secret);
      await click("Copy");
      expect(writeText).toHaveBeenCalledExactlyOnceWith(props.value);
      expect(onCopied).toHaveBeenCalledOnce();

      let visible = false;
      const renderWithVisibility = () => {
        vi.mocked(useState).mockReturnValueOnce([
          visible,
          (next: unknown) => {
            visible = next === true;
          },
        ]);
        return render();
      };

      renderWithVisibility();
      await click("common:secret.show fixture");
      expect(renderWithVisibility()).toContain(props.value);
      await click("common:secret.hide fixture");
      const hidden = renderWithVisibility();
      expect(hidden).toContain(display);
      for (const secret of secrets) expect(hidden).not.toContain(secret);
    },
  );

  it("offers a way to copy manually when the clipboard fails while masked", async () => {
    writeText.mockRejectedValueOnce(new Error("Clipboard unavailable"));
    vi.stubGlobal("document", {
      createElement: () => ({ setAttribute() {}, style: {}, select() {}, remove() {} }),
      body: { appendChild() {} },
      execCommand: () => false,
    });
    const onCopied = vi.fn();
    renderToStaticMarkup(
      <SecretReveal value="fixture-key" label="fixture" copyLabel="Copy" onCopied={onCopied} />,
    );
    await click("Copy");
    expect(onCopied).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledExactlyOnceWith("common:secret.copyFailed");
  });
});
