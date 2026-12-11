import enAuth from "@cockpit-chess/locales/src/en-US/auth.json";
import enCommon from "@cockpit-chess/locales/src/en-US/common.json";
import enValidation from "@cockpit-chess/locales/src/en-US/validation.json";
import { createInstance } from "i18next";
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type FormApi = {
  setFieldValue: (
    name: "token" | "name" | "email" | "password" | "confirmPassword",
    value: string,
  ) => void;
  handleSubmit: () => Promise<void>;
};

const fixture = vi.hoisted(() => ({
  config: undefined as Record<string, unknown> | undefined,
  lang: "en-US",
  search: {} as { redirectTo?: string },
  sessionStatus: "anonymous" as "anonymous" | "pending" | "error",
  resolveRouteSession: vi.fn(),
  bootstrapMutateAsync: vi.fn(),
  bootstrapReset: vi.fn(),
  invalidateQueries: vi.fn(),
  signInEmail: vi.fn(),
  twoFactorEnable: vi.fn(),
  twoFactorVerifyTotp: vi.fn(),
  navigate: vi.fn(),
  announceDocumentIdentity: vi.fn(),
  clearAnonymousOnlyRoute: vi.fn(),
  markAnonymousOnlyRoute: vi.fn(),
  observeDocumentIdentity: vi.fn(() => false),
  replaceDocument: vi.fn(),
  setSessionHint: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  formApis: new Set<FormApi>(),
  buttons: new Map<string, { onClick?: () => unknown; disabled?: boolean }>(),
  otpOnChange: undefined as ((value: string) => void) | undefined,
  totpQrUri: null as string | null,
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  lazyRouteComponent: (await importOriginal<typeof import("@tanstack/react-router")>())
    .lazyRouteComponent,
  createFileRoute: () => (options: Record<string, unknown>) => ({
    options,
    useParams: () => ({ lang: fixture.lang }),
    useSearch: () => fixture.search,
  }),
  redirect: (options: unknown) => ({ redirect: options }),
  useNavigate: () => fixture.navigate,
  Link: ({ to, children, className }: { to: string; children: ReactNode; className?: string }) => (
    <a data-to={to} className={className}>
      {children}
    </a>
  ),
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({
    data: fixture.config,
    isPending: fixture.config === undefined,
    isLoadingError: false,
    refetch: vi.fn(),
  }),
  useMutation: () => ({
    mutateAsync: fixture.bootstrapMutateAsync,
    reset: fixture.bootstrapReset,
  }),
  useQueryClient: () => ({
    invalidateQueries: fixture.invalidateQueries,
    setQueryData: vi.fn(),
  }),
}));

vi.mock("@tanstack/react-form", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-form")>();
  const useForm: typeof actual.useForm = (options) => {
    const form = actual.useForm(options);
    fixture.formApis.add(form as unknown as FormApi);
    return form;
  };
  return { ...actual, useForm };
});

vi.mock("@cockpit-chess/ui/components/button", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cockpit-chess/ui/components/button")>();
  return {
    ...actual,
    Button: (props: ComponentProps<typeof actual.Button>) => {
      const label = props["aria-label"] ?? props.children;
      if (typeof label === "string") {
        fixture.buttons.set(label, {
          onClick: props.onClick as (() => unknown) | undefined,
          disabled: props.disabled,
        });
      }
      return actual.Button(props);
    },
  };
});

vi.mock("@/components/auth/plain-field", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/auth/plain-field")>();
  return {
    ...actual,
    OneTimeCodeField: (props: ComponentProps<typeof actual.OneTimeCodeField>) => {
      fixture.otpOnChange = props.onValueChange;
      return actual.OneTimeCodeField(props);
    },
  };
});

vi.mock("@/hooks/use-auth-session", () => ({
  useAuthSession: () => ({
    state: { status: fixture.sessionStatus },
    actions: { retry: vi.fn() },
  }),
}));

vi.mock("@/lib/route-session", () => ({
  resolveRouteSession: fixture.resolveRouteSession,
}));

vi.mock("@/lib/auth-client", () => ({
  authClient: {
    signIn: { email: fixture.signInEmail },
    twoFactor: { enable: fixture.twoFactorEnable, verifyTotp: fixture.twoFactorVerifyTotp },
  },
}));

vi.mock("@/lib/document-identity", () => ({
  announceDocumentIdentity: fixture.announceDocumentIdentity,
  clearAnonymousOnlyRoute: fixture.clearAnonymousOnlyRoute,
  markAnonymousOnlyRoute: fixture.markAnonymousOnlyRoute,
  observeDocumentIdentity: fixture.observeDocumentIdentity,
  replaceDocument: fixture.replaceDocument,
}));

vi.mock("@/lib/session-hint", () => ({
  setSessionHint: fixture.setSessionHint,
}));

vi.mock("@/utils/orpc", () => ({
  orpc: {
    appConfig: { queryKey: () => ["appConfig"], queryOptions: () => ({}), call: vi.fn() },
    setup: { bootstrapFirstAdmin: { mutationOptions: () => ({}) } },
  },
}));

vi.mock("@cockpit-chess/ui/components/sileo", () => ({
  toast: { error: fixture.toastError, success: fixture.toastSuccess },
}));

vi.mock("@/components/lazy-qr-code", () => ({
  LazyQRCode: ({ value }: { value: string }) => {
    fixture.totpQrUri = value;
    return <svg />;
  },
}));

const { Route } = await import("./setup");
const Page = (
  Route as unknown as {
    options: { component: (() => ReactNode) & { preload?: () => Promise<void> } };
  }
).options.component;
await Page.preload?.();
const beforeLoad = (
  Route as unknown as { options: { beforeLoad: (ctx: unknown) => Promise<void> } }
).options.beforeLoad;

const i18n = createInstance();
beforeAll(async () => {
  await i18n.init({
    lng: "en-US",
    resources: {
      "en-US": { auth: enAuth, common: enCommon, validation: enValidation },
    },
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
  });
});

// Same small in-memory DOM used by reset-password.test.tsx: real React DOM
// and TanStack Form retain their state and input nodes with no jsdom dependency.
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
  remove() {
    this.parentNode?.removeChild(this);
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
  createElementNS(namespace: string, tag: string) {
    return new FakeElement(this, tag, namespace);
  }
  createTextNode(text: string) {
    return new FakeText(this, text);
  }
  createComment(text: string) {
    return new FakeText(this, text, 8);
  }
  execCommand() {
    return false;
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
}

let container: FakeElement;
let root: Root;
let locationAssign: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  fixture.config = undefined;
  fixture.search = {};
  fixture.sessionStatus = "anonymous";
  fixture.resolveRouteSession.mockResolvedValue({ status: "anonymous" });
  fixture.formApis.clear();
  fixture.buttons.clear();
  fixture.otpOnChange = undefined;
  fixture.totpQrUri = null;
  locationAssign = vi.fn();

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
    location: { pathname: "/en-US/setup", assign: locationAssign },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = win;
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  for (const [name, value] of Object.entries(classes)) vi.stubGlobal(name, value);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  container = doc.body.appendChild(doc.createElement("div"));
  root = createRoot(container as unknown as Element);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  vi.unstubAllGlobals();
});

function renderStatic() {
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <Page />
    </I18nextProvider>,
  );
}

async function mountPage() {
  await act(async () => {
    root.render(
      <I18nextProvider i18n={i18n}>
        <Page />
      </I18nextProvider>,
    );
  });
}

async function fillAndSubmitAccountForm(overrides?: Partial<Record<string, string>>) {
  const values = {
    token: "valid-bootstrap-token-43chars-aaaaaaaaaaaaa",
    name: "Primary Admin",
    email: "admin@example.test",
    password: "a-very-long-password-1234",
    confirmPassword: "a-very-long-password-1234",
    ...overrides,
  };
  const [form] = [...fixture.formApis];
  if (!form) throw new Error("missing setup form");
  await act(async () => {
    for (const [name, value] of Object.entries(values)) {
      form.setFieldValue(
        name as "token" | "name" | "email" | "password" | "confirmPassword",
        value ?? "",
      );
    }
  });
  await act(async () => {
    await form.handleSubmit();
  });
}

describe("/$lang/setup", () => {
  it("renders the container-log token instructions and account fields when available", () => {
    fixture.config = {
      forceSso: false,
      bootstrapSetupState: "available",
      bootstrapRequiresAdminEmail: false,
    };
    const html = renderStatic();
    expect(html).toContain(enAuth.bootstrapSetup.title);
    expect(html).toContain(enAuth.bootstrapSetup.logHintTitle);
    expect(html).toContain("[bootstrap]");
    expect(html).toContain('name="token"');
    expect(html).toContain('name="name"');
    expect(html).toContain('name="email"');
    expect(html).toContain('name="password"');
    expect(html).toContain('name="confirmPassword"');
    expect(html).not.toContain(enAuth.bootstrapSetup.adminEmailRestriction);
  });

  it("shows the ADMIN_EMAILS hint only when bootstrapRequiresAdminEmail is true", () => {
    fixture.config = {
      forceSso: false,
      bootstrapSetupState: "available",
      bootstrapRequiresAdminEmail: true,
    };
    const html = renderStatic();
    expect(html).toContain(enAuth.bootstrapSetup.adminEmailRestriction);
  });

  it("renders the restart instructions when the boot token has expired", () => {
    fixture.config = {
      forceSso: false,
      bootstrapSetupState: "expired",
      bootstrapRequiresAdminEmail: false,
    };
    const html = renderStatic();
    expect(html).toContain(enAuth.bootstrapSetup.expiredTitle);
    expect(html).toContain(enAuth.bootstrapSetup.expiredDescription);
    expect(html).toContain(enAuth.bootstrapSetup.checkAgain);
    expect(html).not.toContain('name="token"');
  });

  it("renders the completion card with Sign In when an admin already exists", () => {
    fixture.config = {
      forceSso: false,
      bootstrapSetupState: null,
      bootstrapRequiresAdminEmail: false,
    };
    const html = renderStatic();
    expect(html).toContain(enAuth.bootstrapSetup.completeTitle);
    expect(html).toContain('data-to="/$lang/login"');
    expect(html).not.toContain('name="token"');
  });

  it("redirects authenticated users and FORCE_SSO in beforeLoad", async () => {
    const ctx = (config: Record<string, unknown>) => ({
      context: { queryClient: { ensureQueryData: async () => config } },
      params: { lang: "en-US" },
      search: {},
    });

    await expect(beforeLoad(ctx({ forceSso: false }))).resolves.toBeUndefined();
    await expect(beforeLoad(ctx({ forceSso: true }))).rejects.toMatchObject({
      redirect: { to: "/$lang/login" },
    });

    const ensureQueryData = vi.fn(async () => ({ forceSso: false }));
    fixture.resolveRouteSession.mockResolvedValueOnce({
      status: "authenticated",
      session: { user: { id: "u1" } },
    });
    await expect(
      beforeLoad({
        context: { queryClient: { ensureQueryData } },
        params: { lang: "en-US" },
        search: {},
      }),
    ).rejects.toMatchObject({
      redirect: { href: "/en-US" },
    });
    expect(ensureQueryData).not.toHaveBeenCalled();
  });

  it.each([
    ["BOOTSTRAP_TOKEN_INVALID", enAuth.bootstrapSetup.invalidToken],
    ["BOOTSTRAP_EMAIL_NOT_ALLOWED", enAuth.bootstrapSetup.emailNotAllowed],
    ["BOOTSTRAP_EMAIL_TAKEN", enAuth.bootstrapSetup.emailTaken],
  ])("maps %s to an inline field error and resets mutation state", async (code, message) => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      fixture.config = {
        forceSso: false,
        bootstrapSetupState: "available",
        bootstrapRequiresAdminEmail: false,
      };
      fixture.bootstrapMutateAsync.mockRejectedValueOnce({ code });
      await mountPage();
      await fillAndSubmitAccountForm();
      expect(container.textContent).toContain(message);
      expect(fixture.bootstrapReset).toHaveBeenCalledTimes(1);
      expect(fixture.signInEmail).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("transitions Step 1 → Step 2 optional TOTP enrollment and finishes to APP_HOME", async () => {
    fixture.config = {
      forceSso: false,
      bootstrapSetupState: "available",
      bootstrapRequiresAdminEmail: false,
    };
    fixture.bootstrapMutateAsync.mockResolvedValueOnce({ success: true });
    fixture.signInEmail.mockResolvedValueOnce({
      data: { user: { id: "admin-1" } },
      error: null,
    });
    fixture.twoFactorEnable.mockResolvedValueOnce({
      data: {
        method: "totp",
        totpURI:
          "otpauth://totp/Cockpit%20Chess:admin%40example.test?secret=JBSWY3DPEHPK3PXP&issuer=Cockpit%20Chess&image=https%3A%2F%2Fchess.example.test%2Fpwa-512x512.png",
        backupCodes: ["CODE-1", "CODE-2"],
      },
      error: null,
    });
    fixture.twoFactorVerifyTotp.mockResolvedValueOnce({ data: { status: true }, error: null });

    await mountPage();
    await fillAndSubmitAccountForm();

    expect(fixture.bootstrapReset).toHaveBeenCalledTimes(1);
    expect(fixture.clearAnonymousOnlyRoute).toHaveBeenCalledTimes(1);
    expect(fixture.signInEmail).toHaveBeenCalledWith({
      email: "admin@example.test",
      password: "a-very-long-password-1234",
    });
    expect(fixture.observeDocumentIdentity).toHaveBeenCalledWith("admin-1");
    expect(fixture.replaceDocument).not.toHaveBeenCalled();
    expect(fixture.announceDocumentIdentity).toHaveBeenCalledWith("admin-1");
    expect(fixture.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["appConfig"] });
    expect(fixture.clearAnonymousOnlyRoute.mock.invocationCallOrder[0]).toBeLessThan(
      fixture.signInEmail.mock.invocationCallOrder[0] ?? 0,
    );
    expect(fixture.observeDocumentIdentity.mock.invocationCallOrder[0]).toBeLessThan(
      fixture.invalidateQueries.mock.invocationCallOrder[0] ?? 0,
    );
    expect(container.textContent).toContain(enAuth.bootstrapSetup.totpTitle);

    // Start TOTP enrollment.
    const startBtn = fixture.buttons.get(enAuth.bootstrapSetup.totpStart);
    if (!startBtn?.onClick) throw new Error("missing TOTP start button");
    await act(async () => {
      await startBtn.onClick?.();
    });
    expect(fixture.twoFactorEnable).toHaveBeenCalledWith({
      password: "a-very-long-password-1234",
      method: "totp",
    });
    expect(fixture.totpQrUri).toBe(
      "otpauth://totp/Cockpit%20Chess:admin%40example.test?secret=JBSWY3DPEHPK3PXP&issuer=Cockpit%20Chess&image=https%3A%2F%2Fchess.example.test%2Fpwa-512x512.png",
    );
    expect(container.textContent).not.toContain("JBSWY3DPEHPK3PXP");
    expect(container.textContent).not.toContain("CODE-1");
    const click = async (label: string) => {
      const handler = fixture.buttons.get(label)?.onClick;
      if (!handler) throw new Error(`missing button: ${label}`);
      await act(async () => {
        await handler();
      });
    };
    const writeText = vi.fn().mockResolvedValue(undefined);
    writeText.mockRejectedValueOnce(new Error("Clipboard unavailable"));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await click(enAuth.twoFactor.copyBackupCodesAriaLabel);
    expect(fixture.toastError).toHaveBeenCalledWith(enCommon.secret.copyFailed);
    await click(enAuth.twoFactor.copyBackupCodesAriaLabel);
    await click(enAuth.twoFactor.copySecretAriaLabel);
    expect(writeText.mock.calls).toEqual([
      ["CODE-1\nCODE-2"],
      ["CODE-1\nCODE-2"],
      ["JBSWY3DPEHPK3PXP"],
    ]);
    expect(container.textContent).not.toContain("JBSWY3DPEHPK3PXP");
    expect(container.textContent).not.toContain("CODE-1");

    const seedLabel = enAuth.twoFactor.setupKeyLabel;
    const codesLabel = enAuth.twoFactor.backupCodesLabel;
    await click(enCommon.secret.show.replace("{{label}}", seedLabel));
    expect(container.textContent).toContain("JBSWY3DPEHPK3PXP");
    expect(container.textContent).not.toContain("CODE-1");
    await click(enCommon.secret.show.replace("{{label}}", codesLabel));
    await click(enCommon.secret.hide.replace("{{label}}", seedLabel));
    expect(container.textContent).not.toContain("JBSWY3DPEHPK3PXP");
    expect(container.textContent).toContain("CODE-1\nCODE-2");
    await click(enCommon.secret.hide.replace("{{label}}", codesLabel));
    expect(container.textContent).not.toContain("CODE-1");

    // Verify 6-digit code.
    if (!fixture.otpOnChange) throw new Error("missing TOTP verification input");
    await act(async () => {
      fixture.otpOnChange?.("123456");
    });
    const finishBtn = fixture.buttons.get(enAuth.bootstrapSetup.totpFinish);
    if (!finishBtn?.onClick) throw new Error("missing TOTP finish button");
    await act(async () => {
      await finishBtn.onClick?.();
    });
    expect(fixture.twoFactorVerifyTotp).toHaveBeenCalledWith({ code: "123456" });
    expect(locationAssign).toHaveBeenCalledWith("/en-US");
  });

  it("allows skipping optional TOTP on Step 2 and redirects to safeRedirectTo", async () => {
    fixture.config = {
      forceSso: false,
      bootstrapSetupState: "available",
      bootstrapRequiresAdminEmail: false,
    };
    fixture.search = { redirectTo: "/en-US/admin" };
    fixture.bootstrapMutateAsync.mockResolvedValueOnce({ success: true });
    fixture.signInEmail.mockResolvedValueOnce({
      data: { user: { id: "admin-1" } },
      error: null,
    });

    await mountPage();
    await fillAndSubmitAccountForm();
    const skipBtn = fixture.buttons.get(enAuth.bootstrapSetup.totpSkip);
    if (!skipBtn?.onClick) throw new Error("missing TOTP skip button");
    await act(async () => {
      skipBtn.onClick?.();
    });
    expect(fixture.twoFactorEnable).not.toHaveBeenCalled();
    expect(locationAssign).toHaveBeenCalledWith("/en-US/admin");
  });

  it("replaces the document and aborts Step 2 when a concurrent peer sign-in changed identity", async () => {
    fixture.config = {
      forceSso: false,
      bootstrapSetupState: "available",
      bootstrapRequiresAdminEmail: false,
    };
    fixture.bootstrapMutateAsync.mockResolvedValueOnce({ success: true });
    let resolveSignIn!: (value: { data: { user: { id: string } }; error: null }) => void;
    fixture.signInEmail.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSignIn = resolve;
      }),
    );
    fixture.observeDocumentIdentity.mockReturnValueOnce(true);

    await mountPage();
    const [form] = [...fixture.formApis];
    if (!form) throw new Error("missing setup form");
    await act(async () => {
      form.setFieldValue("token", "valid-bootstrap-token-43chars-aaaaaaaaaaaaa");
      form.setFieldValue("name", "Primary Admin");
      form.setFieldValue("email", "admin@example.test");
      form.setFieldValue("password", "a-very-long-password-1234");
      form.setFieldValue("confirmPassword", "a-very-long-password-1234");
    });
    let submitPromise!: Promise<void>;
    await act(async () => {
      submitPromise = form.handleSubmit();
    });
    expect(fixture.signInEmail).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveSignIn({ data: { user: { id: "new-admin" } }, error: null });
      await submitPromise;
    });

    expect(fixture.observeDocumentIdentity).toHaveBeenCalledWith("new-admin");
    expect(fixture.replaceDocument).toHaveBeenCalledTimes(1);
    expect(fixture.announceDocumentIdentity).not.toHaveBeenCalled();
    expect(fixture.invalidateQueries).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain(enAuth.bootstrapSetup.totpTitle);
  });

  it("falls back to /$lang/login when automatic sign-in fails after admin creation", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      fixture.config = {
        forceSso: false,
        bootstrapSetupState: "available",
        bootstrapRequiresAdminEmail: false,
      };
      fixture.bootstrapMutateAsync.mockResolvedValueOnce({ success: true });
      fixture.signInEmail.mockResolvedValueOnce({
        data: null,
        error: { message: "network glitch" },
      });

      await mountPage();
      await fillAndSubmitAccountForm();

      expect(fixture.markAnonymousOnlyRoute).toHaveBeenCalled();
      expect(fixture.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["appConfig"] });
      expect(fixture.navigate).toHaveBeenCalledWith({
        to: "/$lang/login",
        params: { lang: "en-US" },
        search: { redirectTo: undefined },
      });
    } finally {
      consoleError.mockRestore();
    }
  });
});
