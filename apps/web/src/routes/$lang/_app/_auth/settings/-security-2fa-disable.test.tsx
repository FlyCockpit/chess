import enAuth from "@cockpit-chess/locales/src/en-US/auth.json";
import enCommon from "@cockpit-chess/locales/src/en-US/common.json";
import enSettings from "@cockpit-chess/locales/src/en-US/settings.json";
import { createInstance } from "i18next";
import type { ComponentProps } from "react";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Disable-2FA password step. A wrong password is the field's fault: the
 * mismatch copy goes UNDER the input (`role="alert"`) and focus returns with
 * the text selected — the same treatment the Enable flow gives its field —
 * instead of only a toast. Editing the password or cancelling clears it; any
 * other failure stays a friendly toast.
 *
 * Drives the real route component with the real React DOM client into the
 * small in-memory DOM below (the repo has no DOM library). React's synthetic
 * events never fire there, so the Button/Input mocks capture the exact
 * `onClick`/`onChange` handlers the page wires, and the tests call them
 * directly — the same prop-capture pattern as two-factor-challenge.test.tsx.
 * The fake elements record focus()/select() calls, which is the behaviour
 * under test.
 */
const fixture = vi.hoisted(() => ({
  disableTwoFactor: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  reload: vi.fn(),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (options: unknown) => ({
    options,
    useParams: () => ({ lang: "en-US" }),
    useRouteContext: () => ({
      session: { user: { id: "owner", role: "user", twoFactorEnabled: true } },
    }),
  }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({
    // appConfig: SSO off → the password is required; passwordCapabilities:
    // `canChangePassword` falsy → the change-password card stays out.
    data: { ssoEnabled: false, canChangePassword: false },
    isPending: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useMutation: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: { twoFactor: { disable: fixture.disableTwoFactor } },
}));
vi.mock("@cockpit-chess/ui/components/sileo", () => ({
  toast: { error: fixture.toastError, success: fixture.toastSuccess },
}));

/** The rendered buttons, by their (string) label, with the page's handlers. */
const buttons = vi.hoisted(
  () =>
    new Map<string, { onClick?: () => unknown; disabled?: boolean } & Record<string, unknown>>(),
);
/** The rendered inputs, by id, with the page's onChange and the forwarded ref. */
const inputsById = vi.hoisted(
  () => new Map<string, { onChange?: (event: unknown) => void } & Record<string, unknown>>(),
);

vi.mock("@cockpit-chess/ui/components/button", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cockpit-chess/ui/components/button")>();
  return {
    ...actual,
    Button: (props: ComponentProps<typeof actual.Button>) => {
      if (typeof props.children === "string") {
        buttons.set(props.children, {
          onClick: props.onClick as (() => unknown) | undefined,
          disabled: props.disabled,
        });
      }
      return actual.Button(props);
    },
  };
});
vi.mock("@cockpit-chess/ui/components/input", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cockpit-chess/ui/components/input")>();
  return {
    ...actual,
    Input: (props: ComponentProps<typeof actual.Input>) => {
      if (typeof props.id === "string") {
        inputsById.set(props.id, {
          onChange: props.onChange as ((event: unknown) => void) | undefined,
        });
      }
      return actual.Input(props);
    },
  };
});

// DeleteAccountSection renders beside the 2FA card; give it the same stubs as
// the colocated -security.test.tsx so its account state is quiet and valid.
const sessionFixture = vi.hoisted(() => ({
  state: {
    status: "authenticated",
    session: {
      user: { id: "owner", role: "user" },
      session: { authenticatedAt: new Date(), createdAt: new Date() },
    },
  },
  degraded: false,
  retry: vi.fn(),
  unsubscribe: vi.fn(),
  identityListener: null as (() => void) | null,
  replaced: false,
}));
vi.mock("@/hooks/use-auth-session", () => ({
  useAuthSession: () => ({
    state: sessionFixture.state,
    meta: { isDegraded: sessionFixture.degraded },
    actions: { retry: sessionFixture.retry },
  }),
}));
vi.mock("@/lib/document-identity", () => ({
  markExplicitSignOut: () => () => {},
  leaveDocument: vi.fn(),
  announceSessionChange: vi.fn(),
  isDocumentReplaced: () => sessionFixture.replaced,
  subscribeDocumentIdentity: (listener: () => void) => {
    sessionFixture.identityListener = listener;
    return sessionFixture.unsubscribe;
  },
}));
vi.mock("@/lib/explicit-sign-out", () => ({ signOutAndLeave: vi.fn() }));
vi.mock("@/components/confirm-delete-dialog", () => ({ ConfirmDeleteDialog: () => null }));
vi.mock("@/utils/orpc", () => ({
  orpc: {
    appConfig: { queryOptions: () => ({}) },
    auth: { passwordCapabilities: { queryOptions: () => ({}) } },
    settings: { deleteAccount: { mutationOptions: (options: unknown) => options } },
  },
}));

const { Route } = await import("./security");

type LazyComponent = (() => ReactNode) & { preload?: () => Promise<void> };
const SecuritySettings = (Route as unknown as { options: { component: LazyComponent } }).options
  .component;
await SecuritySettings.preload?.();

const MISMATCH = enSettings.security.currentPasswordMismatch;
const COULD_NOT_DISABLE = enSettings.security.couldNotDisable;
const DISABLE_LABEL = enSettings.security.disable;
const ENTRY_LABEL = enSettings.security.disable2FA;
const CANCEL_LABEL = enCommon.actions.cancel;

const i18n = createInstance();
beforeAll(async () => {
  await i18n.init({
    lng: "en-US",
    resources: { "en-US": { settings: enSettings, auth: enAuth, common: enCommon } },
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
  });
});

// Same minimal in-memory DOM as auth-form-refocus.test.tsx, plus focus()/
// select() call recorders on FakeElement.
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
    const siblings = this.parentNode?.childNodes;
    return siblings ? (siblings[siblings.indexOf(this) + 1] ?? null) : null;
  }
  get previousSibling(): FakeNode | null {
    const siblings = this.parentNode?.childNodes;
    return siblings ? (siblings[siblings.indexOf(this) - 1] ?? null) : null;
  }
  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(text: string) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    if (text) this.appendChild(new FakeText(this.ownerDocument, text));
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
  contains(other: FakeNode | null): boolean {
    for (let node = other; node; node = node.parentNode) if (node === this) return true;
    return false;
  }
  getRootNode(): FakeNode {
    let node: FakeNode = this;
    while (node.parentNode) node = node.parentNode;
    return node;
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
  override get textContent() {
    return this.nodeValue;
  }
  override set textContent(text: string) {
    this.nodeValue = text;
  }
}

class FakeElement extends FakeNode {
  readonly attributes = new Map<string, string>();
  readonly style = { setProperty() {}, removeProperty() {} };
  /** React DOM writes `value`, `type`, `checked` as properties. */
  [property: string]: unknown;
  /** Recorded focus()/select() calls: the inline-error UX under test. */
  focusCalls = 0;
  selectCalls = 0;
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
  setAttributeNS(_namespace: string, name: string, value: unknown) {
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
  removeAttributeNS(_namespace: string, name: string) {
    this.removeAttribute(name);
  }
  focus() {
    this.focusCalls += 1;
  }
  select() {
    this.selectCalls += 1;
  }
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
  createElementNS(namespace: string, tag: string) {
    return new FakeElement(this, tag, namespace);
  }
  createTextNode(text: string) {
    return new FakeText(this, text);
  }
  createComment(text: string) {
    return new FakeText(this, text, 8);
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
}

/** All fake elements with the given tag, depth-first. */
function elements(node: FakeNode, localName: string): FakeElement[] {
  return [
    ...(node instanceof FakeElement && node.localName === localName ? [node] : []),
    ...node.childNodes.flatMap((child) => elements(child, localName)),
  ];
}

/** The <p role="alert"> inline error, when mounted. */
function alertParagraph(doc: FakeDocument): FakeElement | undefined {
  const walk = (node: FakeNode): FakeElement[] => [
    ...(node instanceof FakeElement &&
    node.localName === "p" &&
    node.getAttribute("role") === "alert"
      ? [node]
      : []),
    ...node.childNodes.flatMap(walk),
  ];
  return walk(doc).at(0);
}

describe("Disable 2FA inline password error", () => {
  let root: Root;
  let container: FakeElement;

  beforeEach(async () => {
    fixture.disableTwoFactor.mockReset();
    fixture.toastError.mockReset();
    fixture.toastSuccess.mockReset();
    fixture.reload.mockReset();
    buttons.clear();
    inputsById.clear();
    sessionFixture.state.session.session.authenticatedAt = new Date();
    sessionFixture.replaced = false;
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
      // `disabledSuccess` reloads the page to re-read the session flags.
      location: { reload: fixture.reload },
      addEventListener() {},
      removeEventListener() {},
    };
    doc.defaultView = win;
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("navigator", { onLine: true });
    for (const [name, value] of Object.entries(classes)) vi.stubGlobal(name, value);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = doc.body.appendChild(doc.createElement("div"));
    root = createRoot(container as unknown as Element);
    await i18n.changeLanguage("en-US");
    await act(async () =>
      root.render(
        <I18nextProvider i18n={i18n}>
          <SecuritySettings />
        </I18nextProvider>,
      ),
    );
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** Type into the disable-password field the way the page's handler does. */
  async function type(password: string) {
    const onChange = inputsById.get("disable-password")?.onChange;
    if (!onChange) throw new Error("disable-password onChange missing");
    await act(async () => {
      onChange({ target: { value: password } });
    });
  }

  /** Press the entry button to open the confirm step. */
  async function openConfirm() {
    const onClick = buttons.get(ENTRY_LABEL)?.onClick;
    if (!onClick) throw new Error("Disable Two-Factor entry button missing");
    await act(async () => {
      onClick();
    });
  }

  /** Press the Disable button (the page's own onClick handler). */
  async function submit() {
    const onClick = buttons.get(DISABLE_LABEL)?.onClick;
    if (!onClick) throw new Error("Disable button missing");
    await act(async () => {
      await onClick();
    });
  }

  it("shows a wrong password under the field with focus and selection, not a toast", async () => {
    await openConfirm();
    fixture.disableTwoFactor.mockResolvedValue({
      data: null,
      error: { status: 401, code: "INVALID_PASSWORD" },
    });
    await type("wrong-password");
    expect(container.textContent).not.toContain(MISMATCH);
    await submit();

    expect(container.textContent).toContain(MISMATCH);
    const alert = alertParagraph(container.ownerDocument as FakeDocument);
    expect(alert?.textContent).toBe(MISMATCH);
    // The ref points at the real (fake-DOM) input React created.
    const focused = elements(container, "input").find((candidate) => candidate.focusCalls > 0);
    expect(focused?.getAttribute("id")).toBe("disable-password");
    expect(focused?.focusCalls).toBe(1);
    expect(focused?.selectCalls).toBe(1);
    expect(focused?.getAttribute("aria-invalid")).toBe("true");
    expect(focused?.getAttribute("aria-describedby")).toBe("disable-password-error");
    expect(fixture.toastError).not.toHaveBeenCalled();
    expect(fixture.toastSuccess).not.toHaveBeenCalled();
  });

  it("clears the inline error when the password is edited, then succeeds", async () => {
    await openConfirm();
    fixture.disableTwoFactor
      .mockResolvedValueOnce({ data: null, error: { status: 401, code: "INVALID_PASSWORD" } })
      .mockResolvedValueOnce({ data: {}, error: null });
    await type("wrong-password");
    await submit();
    expect(container.textContent).toContain(MISMATCH);

    await type("fixed-password");
    expect(container.textContent).not.toContain(MISMATCH);
    expect(alertParagraph(container.ownerDocument as FakeDocument)).toBeUndefined();
    const input = elements(container, "input").find(
      (candidate) => candidate.getAttribute("id") === "disable-password",
    );
    expect(input?.getAttribute("aria-invalid")).toBeNull();
    expect(input?.getAttribute("aria-describedby")).toBeNull();

    await submit();
    expect(fixture.disableTwoFactor).toHaveBeenLastCalledWith({ password: "fixed-password" });
    expect(fixture.toastSuccess).toHaveBeenCalledWith(enSettings.security.disabledSuccess);
    expect(fixture.toastError).not.toHaveBeenCalled();
    // The page re-reads the session flags after a successful disable.
    expect(fixture.reload).toHaveBeenCalledOnce();
  });

  it("clears the inline error on Cancel and returns to the entry button", async () => {
    await openConfirm();
    fixture.disableTwoFactor.mockResolvedValue({
      data: null,
      error: { status: 401, code: "INVALID_PASSWORD" },
    });
    await type("wrong-password");
    await submit();
    expect(container.textContent).toContain(MISMATCH);

    const cancel = buttons.get(CANCEL_LABEL);
    await act(async () => {
      cancel?.onClick?.();
    });
    expect(container.textContent).not.toContain(MISMATCH);
    // Back to the entry step: the entry button is back, the field is gone.
    expect(container.textContent).toContain(ENTRY_LABEL);
    expect(elements(container, "input")).toHaveLength(0);
  });

  it("keeps a server failure on the friendly toast instead of the field", async () => {
    await openConfirm();
    fixture.disableTwoFactor.mockResolvedValue({
      data: null,
      error: { status: 500, code: "INTERNAL_SERVER_ERROR" },
    });
    await type("whatever");
    await submit();

    expect(container.textContent).not.toContain(MISMATCH);
    expect(alertParagraph(container.ownerDocument as FakeDocument)).toBeUndefined();
    const input = elements(container, "input").find(
      (candidate) => candidate.getAttribute("id") === "disable-password",
    );
    expect(input?.focusCalls).toBe(0);
    expect(input?.selectCalls).toBe(0);
    expect(fixture.toastError).toHaveBeenCalledWith(COULD_NOT_DISABLE);
    expect(fixture.toastSuccess).not.toHaveBeenCalled();
  });
});
