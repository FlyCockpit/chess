import enAuth from "@cockpit-chess/locales/src/en-US/auth.json";
import enCommon from "@cockpit-chess/locales/src/en-US/common.json";
import { createInstance } from "i18next";
import {
  act,
  type ComponentProps,
  startTransition,
  useCallback,
  useLayoutEffect,
  useRef,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { useIsMountedRef } from "@/hooks/use-is-mounted-ref";

const mocks = vi.hoisted(() => ({
  verifyTotp: vi.fn(),
  verifyOtp: vi.fn(),
  sendOtp: vi.fn(),
  verifyEmailTransport: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  buttons: new Map<string, { onClick?: () => unknown; disabled?: boolean }>(),
}));

vi.mock("@/lib/auth-client", () => ({
  authClient: {
    twoFactor: {
      verifyTotp: mocks.verifyTotp,
      verifyOtp: mocks.verifyOtp,
      sendOtp: mocks.sendOtp,
    },
  },
}));
vi.mock("@/utils/orpc", () => ({
  orpc: { auth: { verifyEmailTransport: { call: mocks.verifyEmailTransport } } },
}));
vi.mock("@cockpit-chess/ui/components/sileo", () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}));
vi.mock("@cockpit-chess/ui/components/button", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cockpit-chess/ui/components/button")>();
  return {
    ...actual,
    Button: (props: ComponentProps<typeof actual.Button>) => {
      if (typeof props.children === "string") {
        mocks.buttons.set(props.children, {
          onClick: props.onClick as (() => unknown) | undefined,
          disabled: props.disabled,
        });
      }
      return actual.Button(props);
    },
  };
});

const {
  cancelTwoFactorChallenge,
  editTwoFactorCode,
  initialTwoFactorState,
  rejectTwoFactorCode,
  startTwoFactorChallenge,
  TwoFactorChallenge,
} = await import("./two-factor-challenge");

const i18n = createInstance();
beforeAll(async () => {
  await i18n.init({
    lng: "en-US",
    resources: { "en-US": { auth: enAuth, common: enCommon } },
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
  });
});

describe("2FA challenge state", () => {
  it("Cancel resets the whole challenge: code, error and email-code mode", () => {
    const midway = rejectTwoFactorCode(
      { ...startTwoFactorChallenge(1), code: "123456", otpSent: true },
      enAuth.errors.invalidTotp,
    );
    expect(midway.active).toBe(true);
    expect(cancelTwoFactorChallenge()).toEqual(initialTwoFactorState);
    expect(cancelTwoFactorChallenge()).not.toBe(initialTwoFactorState);
  });

  it("a rejected code keeps the code to correct, and editing drops the error", () => {
    const rejected = rejectTwoFactorCode(
      { ...startTwoFactorChallenge(1), code: "123456", verifying: true },
      enAuth.errors.invalidTotp,
    );
    expect(rejected).toMatchObject({ code: "123456", verifying: false });
    expect(rejected.error).toBe(enAuth.errors.invalidTotp);
    expect(editTwoFactorCode(rejected, "12345")).toMatchObject({ code: "12345", error: null });
  });
});

describe("TwoFactorChallenge", () => {
  function render(error: string | null) {
    return renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TwoFactorChallenge
          twoFactor={{ ...startTwoFactorChallenge(1), code: "123456", error }}
          setTwoFactor={vi.fn()}
          emailEnabled={false}
          postAuthRedirect="/en-US/dashboard"
          isAttemptActive={() => true}
          onCancel={vi.fn()}
        />
      </I18nextProvider>,
    );
  }

  it("offers a clear Cancel", () => {
    expect(render(null)).toContain(`>${enAuth.twoFactor.cancel}</button>`);
    expect(enAuth.twoFactor.cancel).toBe("Cancel");
  });

  it("disables Cancel while sending an email code", () => {
    const sendingHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TwoFactorChallenge
          twoFactor={{ ...startTwoFactorChallenge(1), sendingOtp: true }}
          setTwoFactor={vi.fn()}
          emailEnabled={true}
          postAuthRedirect="/en-US/dashboard"
          isAttemptActive={() => true}
          onCancel={vi.fn()}
        />
      </I18nextProvider>,
    );
    expect(sendingHtml).toMatch(/<button[^>]*disabled=""[^>]*>Cancel<\/button>/);
  });

  it("shows a wrong code under the field, not only in a toast", () => {
    const html = render(enAuth.errors.invalidTotp);
    const input = html.match(/<input[^>]*id="totp-code"[^>]*>/)?.[0] ?? "";
    expect(input).toContain('aria-invalid="true"');
    expect(input).toContain('aria-describedby="totp-code-error"');
    expect(html).toContain('<div id="totp-code-error" role="alert">');
  });
});

// Minimal in-memory DOM so React's real commit + layout-effect cleanup run.
class FakeNode {
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  constructor(
    readonly ownerDocument: FakeDocument | null,
    readonly nodeType: number,
    readonly nodeName: string,
  ) {}
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): FakeNode | null {
    return this.childNodes.at(-1) ?? null;
  }
  get parentElement(): FakeNode | null {
    return this.parentNode?.nodeType === 1 ? this.parentNode : null;
  }
  get nextSibling(): FakeNode | null {
    const s = this.parentNode?.childNodes;
    return s ? (s[s.indexOf(this) + 1] ?? null) : null;
  }
  get previousSibling(): FakeNode | null {
    const s = this.parentNode?.childNodes;
    return s ? (s[s.indexOf(this) - 1] ?? null) : null;
  }
  appendChild<T extends FakeNode>(child: T): T {
    return this.insertBefore(child, null);
  }
  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    child.parentNode?.removeChild(child);
    const at = ref ? this.childNodes.indexOf(ref) : this.childNodes.length;
    this.childNodes.splice(at, 0, child);
    child.parentNode = this;
    return child;
  }
  removeChild<T extends FakeNode>(child: T): T {
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    child.parentNode = null;
    return child;
  }
  contains(other: FakeNode | null) {
    for (let n = other; n; n = n.parentNode) if (n === this) return true;
    return false;
  }
  getRootNode(): FakeNode {
    let n: FakeNode = this;
    while (n.parentNode) n = n.parentNode;
    return n;
  }
  addEventListener() {}
  removeEventListener() {}
}

class FakeText extends FakeNode {
  constructor(
    doc: FakeDocument | null,
    public nodeValue: string,
    nodeType = 3,
  ) {
    super(doc, nodeType, nodeType === 3 ? "#text" : "#comment");
  }
  get data() {
    return this.nodeValue;
  }
}

class FakeElement extends FakeNode {
  readonly attributes = new Map<string, string>();
  readonly style = { setProperty() {}, removeProperty() {} };
  [property: string]: unknown;
  constructor(
    doc: FakeDocument,
    readonly localName: string,
    readonly namespaceURI: string,
  ) {
    super(doc, 1, localName.toUpperCase());
  }
  get tagName() {
    return this.nodeName;
  }
  setAttribute(name: string, value: unknown) {
    this.attributes.set(name, String(value));
  }
  setAttributeNS(_ns: string, name: string, value: unknown) {
    this.setAttribute(name, value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string) {
    return this.attributes.has(name);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  removeAttributeNS(_ns: string, name: string) {
    this.removeAttribute(name);
  }
  focus() {}
  select() {}
  blur() {}
}

class FakeDocument extends FakeNode {
  readonly documentElement: FakeElement;
  readonly head: FakeElement;
  readonly body: FakeElement;
  readonly activeElement = null;
  defaultView: unknown = null;
  constructor() {
    super(null, 9, "#document");
    this.documentElement = this.appendChild(this.createElement("html"));
    this.head = this.documentElement.appendChild(this.createElement("head"));
    this.body = this.documentElement.appendChild(this.createElement("body"));
  }
  createElement(tag: string) {
    return new FakeElement(this, tag.toLowerCase(), "http://www.w3.org/1999/xhtml");
  }
  createElementNS(ns: string, tag: string) {
    return new FakeElement(this, tag, ns);
  }
  createTextNode(text: string) {
    return new FakeText(this, text);
  }
  createComment(text: string) {
    return new FakeText(this, text, 8);
  }
}

/** Mirrors LoginPage owning `useIsMountedRef` and its page-scoped attempt ref above `AuthConfigGate`. */
function LoginHost({
  gateOpen,
  twoFactor,
  setTwoFactor,
  emailEnabled,
  attemptRef,
  onIsAttemptActive,
}: {
  gateOpen: boolean;
  twoFactor: ComponentProps<typeof TwoFactorChallenge>["twoFactor"];
  setTwoFactor: ComponentProps<typeof TwoFactorChallenge>["setTwoFactor"];
  emailEnabled: boolean;
  attemptRef?: { current: number };
  onIsAttemptActive?: (check: (attempt: number) => boolean) => void;
}) {
  const pageMounted = useIsMountedRef();
  const localAttempt = useRef(twoFactor.attempt);
  const activeAttempt = attemptRef ?? localAttempt;
  const isAttemptActive = useCallback(
    (attempt: number) => pageMounted.current && activeAttempt.current === attempt,
    // pageMounted/activeAttempt are refs (and attemptRef is by contract a
    // stable object), so this stays referentially stable across re-renders.
    [activeAttempt, pageMounted],
  );
  useLayoutEffect(() => {
    onIsAttemptActive?.(isAttemptActive);
  }, [isAttemptActive, onIsAttemptActive]);
  if (!gateOpen) return <div>loading</div>;
  return (
    <TwoFactorChallenge
      twoFactor={twoFactor}
      setTwoFactor={setTwoFactor}
      emailEnabled={emailEnabled}
      postAuthRedirect="/en-US/dashboard"
      isAttemptActive={isAttemptActive}
      onCancel={() => {
        activeAttempt.current += 1;
        setTwoFactor(cancelTwoFactorChallenge());
      }}
    />
  );
}

describe("TwoFactorChallenge lifetime and stale async response guards", () => {
  let root: Root;
  let assign: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mocks.verifyTotp.mockReset();
    mocks.verifyOtp.mockReset();
    mocks.sendOtp.mockReset();
    mocks.verifyEmailTransport.mockReset();
    mocks.toastSuccess.mockReset();
    mocks.toastError.mockReset();
    mocks.buttons.clear();
    assign = vi.fn();
    const doc = new FakeDocument();
    const classes = {
      Node: FakeNode,
      Element: FakeElement,
      HTMLElement: FakeElement,
      HTMLIFrameElement: class {},
    };
    const win = {
      ...classes,
      document: doc,
      location: { assign },
      addEventListener() {},
      removeEventListener() {},
    };
    doc.defaultView = win;
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    for (const [name, value] of Object.entries(classes)) vi.stubGlobal(name, value);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = doc.body.appendChild(doc.createElement("div"));
    root = createRoot(container as unknown as Element);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  it("synchronously suppresses verification redirect at commit time during a React transition unmount", async () => {
    let resolveVerify!: (value: { data: object; error: null }) => void;
    mocks.verifyTotp.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveVerify = resolve;
        }),
    );
    const setTwoFactor = vi.fn();
    const attemptRef = { current: 1 };
    const challenge = { ...startTwoFactorChallenge(1), code: "123456" };
    let isAttemptActive: ((attempt: number) => boolean) | undefined;

    await act(async () => {
      root.render(
        <I18nextProvider i18n={i18n}>
          <LoginHost
            gateOpen={true}
            twoFactor={challenge}
            setTwoFactor={setTwoFactor}
            emailEnabled={false}
            attemptRef={attemptRef}
            onIsAttemptActive={(check) => {
              isAttemptActive = check;
            }}
          />
        </I18nextProvider>,
      );
    });

    const pending = mocks.buttons.get(enAuth.twoFactor.verify)?.onClick?.() as Promise<void>;
    await vi.waitFor(() => expect(mocks.verifyTotp).toHaveBeenCalledOnce());
    setTwoFactor.mockClear();

    // Commit the transition replacement; its ref callback runs synchronously
    // during commit (after layout-effect cleanup, before passive effects).
    // Checking `isAttemptActive(1)` right inside the ref callback proves the
    // attempt is already inactive BEFORE passive effects flush.
    let committedUnmount = false;
    let activeAtCommit: boolean | undefined;
    await act(async () => {
      startTransition(() => {
        root.render(
          <div
            ref={(el) => {
              if (!el) return;
              committedUnmount = true;
              activeAtCommit = isAttemptActive?.(1);
              resolveVerify({ data: {}, error: null });
            }}
          >
            other page
          </div>,
        );
      });
    });
    await pending;

    expect(committedUnmount).toBe(true);
    expect(activeAtCommit).toBe(false);
    expect(assign).not.toHaveBeenCalled();
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(setTwoFactor).not.toHaveBeenCalled();
  });

  it("settles sendingOtp and verifying across a temporary AuthConfigGate flicker while login stays mounted", async () => {
    let resolveSend!: (value: { data: object; error: null }) => void;
    let resolveVerify!: (value: { data: null; error: { status: 500 } }) => void;
    mocks.verifyEmailTransport.mockResolvedValue({ ok: true });
    mocks.sendOtp.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSend = resolve;
        }),
    );
    mocks.verifyTotp.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveVerify = resolve;
        }),
    );

    const attemptRef = { current: 1 };
    let state = { ...startTwoFactorChallenge(1), code: "123456" };
    const setTwoFactor = vi.fn((updater: typeof state | ((prev: typeof state) => typeof state)) => {
      state = typeof updater === "function" ? updater(state) : updater;
    });

    await act(async () => {
      root.render(
        <I18nextProvider i18n={i18n}>
          <LoginHost
            gateOpen={true}
            twoFactor={state}
            setTwoFactor={setTwoFactor}
            emailEnabled={true}
            attemptRef={attemptRef}
          />
        </I18nextProvider>,
      );
    });

    const sendPending = mocks.buttons
      .get(enAuth.twoFactor.emailMeCode)
      ?.onClick?.() as Promise<void>;
    const verifyPending = mocks.buttons.get(enAuth.twoFactor.verify)?.onClick?.() as Promise<void>;
    await vi.waitFor(() => {
      expect(mocks.sendOtp).toHaveBeenCalledOnce();
      expect(mocks.verifyTotp).toHaveBeenCalledOnce();
    });
    expect(state.sendingOtp).toBe(true);
    expect(state.verifying).toBe(true);

    // Gate temporarily swaps to skeleton while LoginHost stays mounted.
    await act(async () => {
      root.render(
        <I18nextProvider i18n={i18n}>
          <LoginHost
            gateOpen={false}
            twoFactor={state}
            setTwoFactor={setTwoFactor}
            emailEnabled={true}
            attemptRef={attemptRef}
          />
        </I18nextProvider>,
      );
    });

    resolveSend({ data: {}, error: null });
    resolveVerify({ data: null, error: { status: 500 } });
    await Promise.all([sendPending, verifyPending]);

    // Both flags cleared so Cancel is re-enabled once the gate reopens.
    expect(state.sendingOtp).toBe(false);
    expect(state.verifying).toBe(false);
    expect(state.otpSent).toBe(true);
  });

  it("isolates page-owned attempts so a separate startTwoFactorChallenge cannot strand an active verification", async () => {
    let resolveVerify!: (value: { data: null; error: { status: 500 } }) => void;
    mocks.verifyTotp.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveVerify = resolve;
        }),
    );

    const attemptRef = { current: 1 };
    let state = { ...startTwoFactorChallenge(1), code: "123456" };
    const setTwoFactor = vi.fn((updater: typeof state | ((prev: typeof state) => typeof state)) => {
      state = typeof updater === "function" ? updater(state) : updater;
    });

    await act(async () => {
      root.render(
        <I18nextProvider i18n={i18n}>
          <LoginHost
            gateOpen={true}
            twoFactor={state}
            setTwoFactor={setTwoFactor}
            emailEnabled={false}
            attemptRef={attemptRef}
          />
        </I18nextProvider>,
      );
    });

    const pending = mocks.buttons.get(enAuth.twoFactor.verify)?.onClick?.() as Promise<void>;
    await vi.waitFor(() => expect(mocks.verifyTotp).toHaveBeenCalledOnce());
    expect(state.verifying).toBe(true);

    // Calling startTwoFactorChallenge() for an unrelated login instance must not
    // touch this page's attempt ref or prevent failure cleanup from resetting verifying.
    startTwoFactorChallenge(99);
    resolveVerify({ data: null, error: { status: 500 } });
    await pending;

    expect(state.verifying).toBe(false);
    expect(mocks.toastError).toHaveBeenCalledOnce();
  });

  it("ignores a stale email-code response when the same login page starts a newer attempt", async () => {
    let resolveSend!: (value: { data: object; error: null }) => void;
    mocks.verifyEmailTransport.mockResolvedValue({ ok: true });
    mocks.sendOtp.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSend = resolve;
        }),
    );
    const attemptRef = { current: 1 };
    let state = startTwoFactorChallenge(1);
    const setTwoFactor = vi.fn((updater: typeof state | ((prev: typeof state) => typeof state)) => {
      state = typeof updater === "function" ? updater(state) : updater;
    });

    await act(async () => {
      root.render(
        <I18nextProvider i18n={i18n}>
          <LoginHost
            gateOpen={true}
            twoFactor={state}
            setTwoFactor={setTwoFactor}
            emailEnabled={true}
            attemptRef={attemptRef}
          />
        </I18nextProvider>,
      );
    });

    const pending = mocks.buttons.get(enAuth.twoFactor.emailMeCode)?.onClick?.() as Promise<void>;
    await vi.waitFor(() => expect(mocks.sendOtp).toHaveBeenCalledOnce());

    // The same login page advances to attempt 2 with typed code before attempt 1's sendOtp resolves.
    attemptRef.current = 2;
    state = { ...startTwoFactorChallenge(2), code: "654321" };
    resolveSend({ data: {}, error: null });
    await pending;

    expect(state.otpSent).toBe(false);
    expect(state.code).toBe("654321");
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });
});
