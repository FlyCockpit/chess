import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import postcss from "postcss";
import { describe, expect, it } from "vitest";

// The theme's state inks and the toast surface, measured from the tokens in
// packages/ui/src/styles/globals.css (docs/design-system.md § Shell rules).
const ui = resolve(import.meta.dirname, "../../../../packages/ui/src");
const css = readFileSync(resolve(ui, "styles/globals.css"), "utf8");
const scopes = [":root", ".dark"] as const;
type Rgb = [number, number, number];

// Convert OKLCH through linear sRGB, clipping out-of-gamut channels before
// encoding. Contrast and alpha compositing then use the displayed sRGB colors.
function oklchToSrgb(l: number, c: number, hue: number): Rgb {
  const a = c * Math.cos((hue * Math.PI) / 180);
  const b = c * Math.sin((hue * Math.PI) / 180);
  const x = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const y = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const z = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const encode = (channel: number) => {
    const v = Math.min(1, Math.max(0, channel));
    return v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
  };
  return [
    encode(4.0767416621 * x - 3.3077115913 * y + 0.2309699292 * z),
    encode(-1.2684380046 * x + 2.6097574011 * y - 0.3413193965 * z),
    encode(-0.0041960863 * x - 0.7034186147 * y + 1.707614701 * z),
  ];
}

/** The raw value of `--name` in `scope`, following one `var()` alias. */
function declaredValue(scope: string, name: string): string {
  // A scope may span several blocks (the shadcn tokens, then the --cc-* arena
  // palette); the last declaration wins, as in the cascade.
  const blocks = postcss
    .parse(css)
    .nodes.filter((node) => node.type === "rule" && node.selector === scope);
  if (blocks.length === 0) throw new Error(`Missing theme ${scope}`);
  const declaration = blocks
    .flatMap((block) => (block.type === "rule" ? block.nodes : []))
    .findLast((node) => node.type === "decl" && node.prop === `--${name}`);
  const value = declaration?.type === "decl" ? declaration.value : "";
  const alias = /^var\(--([\w-]+)\)$/.exec(value);
  if (alias?.[1]) return declaredValue(scope, alias[1]);
  return value;
}

function token(scope: string, name: string): Rgb {
  const value = declaredValue(scope, name);
  const match = /^oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)$/.exec(value);
  if (!match) throw new Error(`Unsupported --${name} in ${scope}: ${value}`);
  return oklchToSrgb(Number(match[1]), Number(match[2]), Number(match[3]));
}

/** A token that carries an alpha channel too (`oklch(L C H / A)`), which `token()`
 * rejects: the board's halos and the lookup's fill are translucent. */
function ink(scope: string, name: string): { rgb: Rgb; alpha: number } {
  return parseOklch(declaredValue(scope, name), `--${name} in ${scope}`);
}

function parseOklch(value: string, label: string): { rgb: Rgb; alpha: number } {
  const match = /oklch\(([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+))?\)/.exec(value);
  if (!match) throw new Error(`Unsupported ${label}: ${value}`);
  return {
    rgb: oklchToSrgb(Number(match[1]), Number(match[2]), Number(match[3])),
    alpha: match[4] === undefined ? 1 : Number(match[4]),
  };
}

function over(fg: Rgb, alpha: number, bg: Rgb): Rgb {
  return [
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
  ];
}

function luminance([r, g, b]: Rgb): number {
  const decode = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * decode(r) + 0.7152 * decode(g) + 0.0722 * decode(b);
}

function contrast(a: Rgb, b: Rgb): number {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** The OKLab coordinates of a displayed sRGB colour. */
function toOklab(rgb: Rgb): Rgb {
  const decode = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const [r, g, b] = [decode(rgb[0]), decode(rgb[1]), decode(rgb[2])];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/** Perceptual distance (ΔE_OK). A luminance ratio is blind to a hue wash that keeps
 * the brightness: a translucent highlight on a square shows up in this one. */
function deltaE(a: Rgb, b: Rgb): number {
  const x = toOklab(a);
  const y = toOklab(b);
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
}

/** The OKLCH hue of a displayed sRGB colour, in degrees (0 = pink-red, 150 = green). */
function hueOf(rgb: Rgb): number {
  const [, a, b] = toOklab(rgb);
  return ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
}

describe("theme contrast (WCAG AA)", () => {
  it("calibrates conversion, luminance and compositing against known colors", () => {
    expect(contrast([0, 0, 0], [1, 1, 1])).toBe(21);
    expect(contrast([1, 1, 1], [0, 0, 0])).toBe(21);
    expect(contrast([0.5, 0.5, 0.5], [0.5, 0.5, 0.5])).toBe(1);
    expect(luminance([0.5, 0.5, 0.5])).toBeCloseTo(0.214041, 6);
    expect(oklchToSrgb(0, 0, 0)).toEqual([0, 0, 0]);
    expect(oklchToSrgb(1, 0, 0)[0]).toBeCloseTo(1);
    expect(over([1, 0, 0], 0.5, [0, 0, 1])).toEqual([0.5, 0, 0.5]);
  });

  it.each(scopes)("%s state inks reach 4.5:1 on background, card and popover", (scope) => {
    // Badges, alerts and toasts write in these colours.
    for (const ink of ["state-success", "state-warning", "state-info", "state-loading"]) {
      for (const surface of ["background", "card", "popover"]) {
        expect(
          contrast(token(scope, ink), token(scope, surface)),
          `${scope} ${ink} on ${surface}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it.each(scopes)("%s the brand accent is one green, readable as a fill and as ink", (scope) => {
    // The signed-in shell and the arena share one accent: the arena's --cc-accent*
    // alias the shadcn tokens instead of carrying their own values.
    const declared = (name: string) =>
      postcss
        .parse(css)
        .nodes.filter((node) => node.type === "rule" && node.selector === scope)
        .flatMap((block) => (block.type === "rule" ? block.nodes : []))
        .findLast((node) => node.type === "decl" && node.prop === `--${name}`);
    const value = (name: string) => {
      const decl = declared(name);
      return decl?.type === "decl" ? decl.value : "";
    };
    expect(value("cc-accent")).toBe("var(--primary)");
    expect(value("cc-accent-fg")).toBe("var(--primary-foreground)");
    expect(value("cc-accent-text")).toBe("var(--primary-ink)");
    expect(value("sidebar-primary")).toBe("var(--primary)");
    expect(value("sidebar-ring")).toBe("var(--ring)");
    // A green, not the old blue: the hue sits in the green band. The focus
    // ring is the same green: --primary-ink, or a deeper step of its ramp
    // where --primary-ink is too close to the resting --input (light).
    const hueOf = (name: string) => {
      const own = value(name);
      const alias = /^var\(--([\w-]+)\)$/.exec(own)?.[1];
      return Number(/^oklch\([\d.]+ [\d.]+ ([\d.]+)\)$/.exec(alias ? value(alias) : own)?.[1]);
    };
    for (const name of ["primary", "primary-ink", "ring"]) {
      expect(hueOf(name), `${scope} --${name} hue`).toBeGreaterThan(130);
      expect(hueOf(name), `${scope} --${name} hue`).toBeLessThan(170);
    }
    // Text on a filled accent (buttons, a checked checkbox's mark).
    expect(
      contrast(token(scope, "primary-foreground"), token(scope, "primary")),
      `${scope} primary-foreground on primary`,
    ).toBeGreaterThanOrEqual(4.5);
    // The accent on its own (links, the active tab, switch and slider fills,
    // focus rings) is text-grade on every surface it sits on.
    const surfaces = ["background", "card", "popover", "muted", "cc-bg", "cc-surface", "cc-raised"];
    for (const surface of surfaces) {
      expect(
        contrast(token(scope, "primary-ink"), token(scope, surface)),
        `${scope} primary-ink on ${surface}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
    if (scope === ".dark")
      expect(
        contrast(token(scope, "primary-ink"), token(".dark .cc-public-shell", "muted")),
        ".dark primary-ink on arena muted",
      ).toBeGreaterThanOrEqual(4.5);
    // A checked switch's thumb on its accent track: bg-background in light,
    // bg-primary-foreground in dark (components/switch.tsx).
    const thumb = token(scope, scope === ".dark" ? "primary-foreground" : "background");
    expect(
      contrast(thumb, token(scope, "primary-ink")),
      `${scope} switch thumb`,
    ).toBeGreaterThanOrEqual(3);
  });

  it.each(scopes)(
    "%s field outlines (--input) reach 3:1 on every surface a field sits on",
    (scope) => {
      // WCAG 1.4.11 non-text contrast: the border is what shows where to type.
      // --border is decorative (dividers, cards) and is not held to this.
      // Shared fields also sit on the arena's page and panels (--cc-*).
      const surfaces = [
        "background",
        "card",
        "popover",
        "muted",
        "cc-bg",
        "cc-surface",
        "cc-raised",
      ].map((name): [string, Rgb] => [name, token(scope, name)]);
      // The dark arena repaints --muted (`.dark .cc-public-shell`).
      if (scope === ".dark")
        surfaces.push(["arena muted", token(".dark .cc-public-shell", "muted")]);
      for (const [name, surface] of surfaces) {
        expect(
          contrast(token(scope, "input"), surface),
          `${scope} input on ${name}`,
        ).toBeGreaterThanOrEqual(3);
      }
      // The dark field fill (bg-input/30) must keep placeholder text readable.
      if (scope === ".dark") {
        for (const surface of ["background", "card", "popover"]) {
          const fill = over(token(scope, "input"), 0.3, token(scope, surface));
          expect(
            contrast(token(scope, "muted-foreground"), fill),
            `${scope} placeholder on input fill over ${surface}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    },
  );

  it("rejects the original low-contrast --input", () => {
    // The original light --input was 1.25:1 on white.
    expect(contrast(oklchToSrgb(0.925, 0.005, 214.3), token(":root", "background"))).toBeLessThan(
      3,
    );
  });

  it("draws the accent on the page in --primary-ink, never the light --primary fill", () => {
    // --primary (the arena's light green) is a fill under dark text, about 1.7:1
    // on a white page; a track, thumb outline or text in it would not read.
    const read = (path: string) => readFileSync(resolve(ui, path), "utf8");
    const web = (path: string) => readFileSync(resolve(import.meta.dirname, "..", path), "utf8");
    expect(read("components/switch.tsx")).toContain("data-checked:bg-primary-ink ");
    const range = read("components/range-field.tsx");
    expect(range).toContain('Indicator className="h-full bg-primary-ink"');
    expect(range).toContain("border-2 border-primary-ink ");
    expect(read("components/button.tsx")).toContain('link: "text-primary-ink ');
    expect(web("components/bottom-nav.tsx")).toContain(" text-primary-ink ");
    expect(web("components/chess/video/video-export-dialog.tsx")).toContain("bg-primary-ink ");
    for (const source of [read("components/button.tsx"), web("components/bottom-nav.tsx")])
      expect(source).not.toMatch(/(?<![\w-])text-primary(?![\w-])/);
  });

  it("paints native inputs with --cc-accent-text (--primary-ink), never the light mint --cc-accent", () => {
    const arena = readFileSync(resolve(import.meta.dirname, "../index.css"), "utf8");
    const decls: string[] = [];
    postcss.parse(arena).walkDecls("accent-color", (decl) => {
      decls.push(decl.value);
    });
    expect(decls.length).toBeGreaterThanOrEqual(4);
    for (const value of decls) {
      expect(value).toBe("var(--cc-accent-text)");
    }
    // The browser picks a white checkmark on dark accents (light mode) and a
    // dark checkmark on light accents (dark mode); both clear WCAG AA.
    expect(contrast([1, 1, 1], token(":root", "cc-accent-text"))).toBeGreaterThanOrEqual(4.5);
    expect(contrast([0, 0, 0], token(".dark", "cc-accent-text"))).toBeGreaterThanOrEqual(4.5);
    // Discriminate against the old light mint --cc-accent on light surfaces.
    expect(contrast(token(":root", "cc-accent"), token(":root", "cc-raised"))).toBeLessThan(3);
  });

  it.each([
    "switch.tsx",
    "checkbox.tsx",
    "toggle.tsx",
    "button.tsx",
    "input.tsx",
    "select.tsx",
    "textarea.tsx",
  ])(
    "%s draws an opaque --ring when focused (a half-opacity ring is about 2.2:1 on white)",
    (file) => {
      // Switch, checkbox and toggle have no border of their own that turns --ring
      // on focus (a checked switch's border would match its --primary-ink track),
      // so the ring is the whole indicator. Buttons and fields also turn their
      // border --ring; the 2px ring around it was a 1px half-opacity one on
      // buttons. Opaque --ring is checked at 3:1 on every surface below.
      const source = readFileSync(resolve(ui, "components", file), "utf8");
      expect(source).toContain("focus-visible:ring-2 ");
      expect(source).toMatch(/focus-visible:ring-ring(?![\w/-])/);
      expect(source).not.toMatch(/focus-visible:ring-ring\/\d+/);
    },
  );

  it("the global focus outline is the opaque --ring", () => {
    // Links and nav items show only the browser outline; at 50% it was ~2.2:1 on white.
    expect(css).toContain("@apply border-border outline-ring;");
    expect(css).not.toMatch(/outline-ring\/\d+/);
  });

  it.each(scopes)("%s the eval-graph cursor has a dark edge on the light graph fill", (scope) => {
    // The mint cursor is ~1.5:1 on the fixed White fill; an opaque --cc-accent-fg
    // line 1px wider on each side is drawn under it (components/chess/eval-bar.tsx).
    const arena = readFileSync(resolve(import.meta.dirname, "../index.css"), "utf8");
    const rule = (name: string) => new RegExp(`\\.${name} \\{([^}]*)\\}`).exec(arena)?.[1] ?? "";
    const width = (body: string) => Number(/stroke-width: (\d+);/.exec(body)?.[1]);
    const cursor = rule("cc-eval-graph-cursor");
    const edge = rule("cc-eval-graph-cursor-edge");
    expect(cursor).toContain("stroke: var(--cc-accent);");
    expect(edge).toContain("stroke: var(--cc-accent-fg);");
    for (const body of [cursor, edge]) expect(body).toContain("vector-effect: non-scaling-stroke;");
    expect(width(edge) - width(cursor)).toBeGreaterThanOrEqual(2);
    const svg = readFileSync(
      resolve(import.meta.dirname, "../components/chess/eval-bar.tsx"),
      "utf8",
    );
    expect(svg.indexOf('className="cc-eval-graph-cursor-edge"')).toBeGreaterThan(-1);
    expect(svg.indexOf('className="cc-eval-graph-cursor-edge"')).toBeLessThan(
      svg.indexOf('className="cc-eval-graph-cursor"'),
    );
    const fill = /\.cc-eval-graph-white \{[^}]*fill: oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)/.exec(
      arena,
    );
    expect(fill).not.toBeNull();
    const whiteFill = oklchToSrgb(Number(fill?.[1]), Number(fill?.[2]), Number(fill?.[3]));
    expect(contrast(token(scope, "cc-accent-fg"), whiteFill)).toBeGreaterThanOrEqual(3);
  });

  it("an Off switch fills its track with the opaque --input, which the 3:1 checks cover", () => {
    // A translucent track (dark:bg-input/80) composites below 3:1 on a card.
    const source = readFileSync(resolve(ui, "components/switch.tsx"), "utf8");
    expect(source).toContain("data-unchecked:bg-input ");
    expect(source).not.toMatch(/data-unchecked:bg-input\/\d+/);
  });

  it("draws every menu and popup on an opaque popover surface", () => {
    // A translucent menu (bg-popover/70 + blur) let a banner tint it, and the
    // select popup kept it after the dropdown menu was fixed. Every class
    // string that paints a popover surface (text-popover-foreground) in every
    // ui component is checked, so a new menu, combobox or picker is covered.
    const surfaces: string[] = [];
    for (const file of readdirSync(resolve(ui, "components"))) {
      if (!file.endsWith(".tsx") || file.endsWith(".test.tsx")) continue;
      const text = readFileSync(resolve(ui, "components", file), "utf8");
      for (const match of text.matchAll(/"([^"\n]*text-popover-foreground[^"\n]*)"/g)) {
        const literal = match[1] ?? "";
        surfaces.push(file);
        expect(literal, file).toMatch(/(?:^|\s)bg-popover(?:\s|$)/);
        expect(literal, file).not.toMatch(/bg-popover\/\d+|backdrop-/);
      }
      expect(text, file).not.toMatch(/bg-popover\/\d+/);
    }
    // The scan must find the popups it is meant to check.
    for (const file of ["dropdown-menu.tsx", "select.tsx", "popover.tsx", "command.tsx"]) {
      expect(surfaces, file).toContain(file);
    }
  });

  // Every surface a shared control sits on: the shell's and the arena's.
  const controlSurfaces = (scope: (typeof scopes)[number]): [string, Rgb][] => {
    const surfaces = [
      "background",
      "card",
      "popover",
      "muted",
      "cc-bg",
      "cc-surface",
      "cc-raised",
    ].map((name): [string, Rgb] => [name, token(scope, name)]);
    if (scope === ".dark") surfaces.push(["arena muted", token(".dark .cc-public-shell", "muted")]);
    return surfaces;
  };

  it.each(scopes)("%s focus is clearly stronger than the resting outline", (scope) => {
    // The focus ring (WCAG 1.4.11) reaches 3:1 on every surface, and the
    // focused border (border-ring) differs from the resting --input outline
    // by 2:1 or more, not only the 2px ring around it.
    for (const [name, surface] of controlSurfaces(scope)) {
      expect(
        contrast(token(scope, "ring"), surface),
        `${scope} ring on ${name}`,
      ).toBeGreaterThanOrEqual(3);
      // The dark fields sit on their own fill (bg-input/30), next to the ring.
      if (scope === ".dark") {
        const fill = over(token(scope, "input"), 0.3, surface);
        expect(
          contrast(token(scope, "ring"), fill),
          `${scope} ring on the field fill over ${name}`,
        ).toBeGreaterThanOrEqual(3);
      }
    }
    for (const ring of ["ring", "sidebar-ring"]) {
      expect(
        contrast(token(scope, ring), token(scope, "input")),
        `${scope} ${ring} vs input`,
      ).toBeGreaterThanOrEqual(2);
    }
  });

  it.each(scopes)("%s invalid borders reach 3:1 on the surface and the field fill", (scope) => {
    // The invalid border is opaque --destructive in both themes (no dark /50).
    for (const [name, surface] of controlSurfaces(scope)) {
      const fills: [string, Rgb][] = [[name, surface]];
      if (scope === ".dark")
        fills.push([`the field fill over ${name}`, over(token(scope, "input"), 0.3, surface)]);
      for (const [where, fill] of fills) {
        expect(
          contrast(token(scope, "destructive"), fill),
          `${scope} destructive border on ${where}`,
        ).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("controls draw opaque invalid borders and outline buttons use the field outline", () => {
    for (const file of ["button", "checkbox", "input", "select", "switch", "textarea"]) {
      const source = readFileSync(resolve(ui, "components", `${file}.tsx`), "utf8");
      expect(source, file).not.toMatch(/border-destructive\/\d+/);
    }
    // The outline button's border is its only edge (theme toggle, Sign In):
    // --input (3:1, checked above) in both themes, never the decorative --border.
    const button = readFileSync(resolve(ui, "components/button.tsx"), "utf8");
    const outline = /outline:\s*"([^"]*)"/.exec(button)?.[1] ?? "";
    expect(outline).toMatch(/(?:^|\s)border-input(?:\s|$)/);
    expect(outline).not.toMatch(/border-border|dark:border-/);
  });

  it("measures the old focus and invalid colours as failing, so the checks discriminate", () => {
    // The old light ring was --primary-ink, 1.7:1 against the resting --input.
    expect(contrast(oklchToSrgb(0.48, 0.12, 155), token(":root", "input"))).toBeLessThan(2);
    // The old dark invalid border (destructive/50) on the field fill over a card.
    const fill = over(token(".dark", "input"), 0.3, token(".dark", "card"));
    expect(contrast(over(token(".dark", "destructive"), 0.5, fill), fill)).toBeLessThan(3);
  });

  it.each(scopes)("%s toasts are a popover surface with 4.5:1 inks", (scope) => {
    // sileo's own palette inverts the theme; globals.css repaints it from the
    // tokens. Every state ink it maps and its text colour must hold up on the
    // fill it maps. See docs/design-system.md § Shell rules
    const rules = postcss.parse(css).nodes.filter((node) => node.type === "rule");
    const declarations = (selector: string) => {
      const rule = rules.find((node) => node.type === "rule" && node.selector === selector);
      if (rule?.type !== "rule") throw new Error(`Missing toast rule ${selector}`);
      return new Map(
        rule.nodes.flatMap((node) => (node.type === "decl" ? [[node.prop, node.value]] : [])),
      );
    };
    const alias = (value: string | undefined) => /^var\(--([\w-]+)\)$/.exec(value ?? "")?.[1];
    const fill = alias(
      declarations(":root [data-sileo-viewport] :is([data-sileo-pill], [data-sileo-body])").get(
        "fill",
      ),
    );
    expect(fill).toBe("popover");
    const surface = token(scope, "popover");
    const viewport = declarations(":root [data-sileo-viewport]");
    const states = ["success", "loading", "error", "warning", "info", "action"];
    for (const state of states) {
      const ink = alias(viewport.get(`--sileo-state-${state}`));
      expect(ink, `--sileo-state-${state} maps to a token`).toBeDefined();
      expect(
        contrast(token(scope, ink ?? ""), surface),
        `${scope} toast ${state} (${ink}) on popover`,
      ).toBeGreaterThanOrEqual(4.5);
    }
    // The badge ink sits on the pill itself (contrast above), not on a tint.
    expect(
      declarations(":root [data-sileo-viewport] [data-sileo-badge][data-state]").get(
        "--sileo-tone-bg",
      ),
    ).toBe("transparent");
    for (const selector of [
      ":root [data-sileo-viewport] [data-sileo-title][data-state]",
      ":root [data-sileo-viewport] [data-sileo-description]",
    ]) {
      const text = alias(declarations(selector).get("color"));
      expect(text, selector).toBe("popover-foreground");
    }
    expect(contrast(token(scope, "popover-foreground"), surface)).toBeGreaterThanOrEqual(4.5);
    // A long title must not outgrow sileo's 350px pill (the icon ended up
    // half outside it): the header row is capped and the title ellipsised.
    expect(
      declarations(":root [data-sileo-viewport] [data-sileo-header-inner]").get("max-width"),
    ).toBe("calc(var(--sileo-width) - 1rem - 10px)");
    expect(
      declarations(":root [data-sileo-viewport] [data-sileo-header-inner] [data-sileo-title]").get(
        "text-overflow",
      ),
    ).toBe("ellipsis");
    // Narrow phones shrink the toast width below 350px, and card toasts with a
    // wrapped description paint the same popover surface and foreground tokens.
    expect(viewport.get("--sileo-width")).toBe("min(350px, calc(100vw - 1.5rem))");
    const card = declarations(
      ":root [data-sileo-viewport] [data-sileo-toast]:has([data-sileo-content])",
    );
    expect(alias(card.get("background-color"))).toBe("popover");
    expect(alias(card.get("color"))).toBe("popover-foreground");
    // Short pills clip empty SVG margins and align cleanly on narrow phones in
    // left, center, and right viewport positions.
    expect(
      declarations(
        ":root [data-sileo-viewport] [data-sileo-toast]:not(:has([data-sileo-content])) [data-sileo-canvas]",
      ).get("overflow-x"),
    ).toBe("clip");
    for (const edge of ["left", "center", "right"]) {
      expect(
        declarations(
          `:root\n  [data-sileo-viewport][data-position$="${edge}"]\n  [data-sileo-toast]:not(:has([data-sileo-content]))\n  [data-sileo-svg]`,
        ).get("position"),
        `short pill SVG alignment for ${edge}`,
      ).toBe("relative");
    }
    // The action button ("Try again") writes --popover-foreground on an 8%
    // (14% on hover) tint of itself over the pill.
    const button = declarations(":root [data-sileo-viewport] [data-sileo-button][data-state]");
    expect(alias(button.get("--sileo-btn-color"))).toBe("popover-foreground");
    for (const key of ["--sileo-btn-bg", "--sileo-btn-bg-hover"]) {
      const mix = /^color-mix\(in oklch, var\(--popover-foreground\) (\d+)%, transparent\)$/.exec(
        button.get(key) ?? "",
      );
      expect(mix, key).not.toBeNull();
      const fillColor = over(token(scope, "popover-foreground"), Number(mix?.[1]) / 100, surface);
      expect(
        contrast(token(scope, "popover-foreground"), fillColor),
        `${scope} toast button text on ${key}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("search fields in menus and pickers", () => {
  it.each(scopes)("%s muted-foreground reaches 4.5:1 on muted", (scope) => {
    const pairs: [string, Rgb, Rgb][] = [
      ["muted", token(scope, "muted-foreground"), token(scope, "muted")],
    ];
    // The dark arena repaints --muted and --muted-foreground (`.dark .cc-public-shell`).
    if (scope === ".dark")
      pairs.push([
        "arena muted",
        token(".dark .cc-public-shell", "muted-foreground"),
        token(".dark .cc-public-shell", "muted"),
      ]);
    for (const [name, ink, fill] of pairs) {
      expect(contrast(ink, fill), `${scope} muted-foreground on ${name}`).toBeGreaterThanOrEqual(
        4.5,
      );
    }
  });

  it.each(["command.tsx", "async-combobox.tsx", "multi-async-combobox.tsx"])(
    "%s: the placeholder is muted-foreground on an opaque muted fill",
    (file) => {
      // Tailwind's default placeholder is the text colour at 50%, and a
      // translucent bg-input fill moves with the --input outline token: the
      // Create Match model search fell to ~4.23:1 in dark when --input
      // reached 3:1.
      const source = readFileSync(resolve(ui, "components", file), "utf8");
      expect(source).toContain("placeholder:text-muted-foreground");
      // Unprefixed and dark: InputGroup's own `dark:bg-input/30` would
      // otherwise win in the dark theme.
      expect(source).toMatch(/InputGroup className="[^"]*(?<![\w:-])bg-muted[^"]*dark:bg-muted/);
      expect(source).not.toMatch(/InputGroup className="[^"]*bg-input\/\d+/);
    },
  );
});

describe("hovered field fills", () => {
  it("keep placeholder text readable on every hovered --input fill", () => {
    // Select and outline triggers hover to a stronger `bg-input/NN` while they
    // still show a muted placeholder; at /50 the dark fill fell below 4.5:1
    // once --input reached 3:1. Every `hover:bg-input/NN` in the ui package
    // and the app is checked in the themes it applies to.
    const roots = [ui, resolve(import.meta.dirname, "..")];
    const fills: string[] = [];
    for (const root of roots) {
      for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
        if (!/\.tsx?$/.test(file) || /\.test\.tsx?$/.test(file)) continue;
        const source = readFileSync(resolve(root, file), "utf8");
        for (const match of source.matchAll(/(?<![\w-])((?:[\w-]+:)*hover:)bg-input\/(\d+)/g)) {
          const alpha = Number(match[2]) / 100;
          fills.push(`${file}: ${match[0]}`);
          const themes = (match[1] ?? "").split(":").includes("dark")
            ? [".dark"]
            : [":root", ".dark"];
          for (const scope of themes) {
            // Triggers also sit in the arena (the header's language switcher),
            // whose dark theme repaints --muted-foreground.
            const inks: [string, Rgb][] = [["", token(scope, "muted-foreground")]];
            if (scope === ".dark")
              inks.push([" (arena)", token(".dark .cc-public-shell", "muted-foreground")]);
            for (const surface of ["background", "card", "popover", "cc-bg", "cc-surface"]) {
              const fill = over(token(scope, "input"), alpha, token(scope, surface));
              for (const [where, ink] of inks) {
                expect(
                  contrast(ink, fill),
                  `${scope} placeholder${where} on ${match[0]} over ${surface} (${file})`,
                ).toBeGreaterThanOrEqual(4.5);
              }
            }
          }
        }
      }
    }
    // The select, outline-button and language-switcher hovers.
    expect(fills.length).toBeGreaterThanOrEqual(3);
  });

  it("measures the old /50 dark hover as failing, so the check discriminates", () => {
    const fill = over(token(".dark", "input"), 0.5, token(".dark", "card"));
    expect(contrast(token(".dark", "muted-foreground"), fill)).toBeLessThan(4.5);
  });
});

describe("toast placement and touch targets", () => {
  const root = postcss.parse(css);
  // Every declaration of `prop` in rules matching `selector`, with the
  // @media params it sits under ("" at the top level or in @layer).
  function find(selector: string, prop: string) {
    const found: { value: string; media: string }[] = [];
    root.walkRules((rule) => {
      if (rule.selector !== selector) return;
      let media = "";
      for (let parent = rule.parent; parent && parent.type !== "root"; parent = parent.parent) {
        if (parent.type === "atrule" && parent.name === "media") media = parent.params;
      }
      rule.walkDecls(prop, (declaration) => {
        found.push({ value: declaration.value, media });
      });
    });
    return found;
  }

  it("bottom toasts sit above the phone bottom nav, and above the safe area without one", () => {
    // Both of the Toaster's corners (bottom-center, bottom-right) are bottom ones.
    expect(find(':root [data-sileo-viewport][data-position^="bottom"]', "bottom")).toEqual([
      { value: "max(var(--bottom-nav-height), var(--safe-area-bottom))", media: "" },
    ]);
    // 0 unless a BottomNav is on screen, which is only below md (48rem).
    expect(find(":root", "--bottom-nav-height")).toEqual([{ value: "0px", media: "" }]);
    expect(find(":root:has([data-bottom-nav])", "--bottom-nav-height")).toEqual([
      { value: "calc(var(--bottom-nav-bar) + var(--safe-area-bottom))", media: "(width < 48rem)" },
    ]);
    // The nav draws its bar at --bottom-nav-bar, hides from md, and pads the
    // safe area itself, so the offset is exactly the room it takes.
    expect(find(":root", "--bottom-nav-bar")).toEqual([{ value: "3.5rem", media: "" }]);
    const nav = readFileSync(resolve(import.meta.dirname, "../components/bottom-nav.tsx"), "utf8");
    const bars = [...nav.matchAll(/<nav\b[\s\S]*?<div className="([^"]*)"/g)].map((m) => m[1]);
    expect(bars.length).toBe(2);
    for (const bar of bars) expect(bar).toContain("h-(--bottom-nav-bar)");
    expect(nav.match(/data-bottom-nav\b/g)?.length).toBe(2);
    expect(nav.match(/md:hidden/g)?.length).toBe(2);
    expect(nav.match(/paddingBottom: "var\(--safe-area-bottom\)"/g)?.length).toBe(2);
  });

  it("a toast's action button is at least 44px tall on a touch screen", () => {
    // sileo draws it 1.75rem (28px) tall with a fixed `height`.
    expect(find(":root [data-sileo-viewport] [data-sileo-button]", "min-height")).toEqual([
      { value: "44px", media: "(pointer: coarse)" },
    ]);
    expect(find(":root [data-sileo-viewport] [data-sileo-button]", "height")).toEqual([
      { value: "auto", media: "(pointer: coarse)" },
    ]);
  });
});

describe("the Christmas board (one palette in both themes)", () => {
  // The board's squares, pieces and marks keep one palette in both themes
  // (`theme-exempt` in index.css), so these are plain measurements of the
  // literals rather than per-scope ones. The squares and the marks drawn in
  // index.css are read there; the lookup and illegal tokens live in globals.css.
  const arena = readFileSync(resolve(import.meta.dirname, "../index.css"), "utf8");
  const arenaRoot = postcss.parse(arena);
  /** The last `prop` declared by a rule whose selector list names `selector`. */
  function boardDecl(selector: string, prop: string): string {
    const found: string[] = [];
    arenaRoot.walkRules((rule) => {
      if (rule.selectors.includes(selector))
        rule.walkDecls(prop, (decl) => {
          found.push(decl.value);
        });
    });
    const value = found.at(-1);
    if (value === undefined) throw new Error(`Missing ${prop} on ${selector} in index.css`);
    return value;
  }
  const board = (selector: string, prop: string) =>
    parseOklch(boardDecl(selector, prop), `${selector} ${prop}`);

  const green = board(".cc-light", "background").rgb;
  const red = board(".cc-dark", "background").rgb;
  /** Each square with the corner label it draws: [name, colour, label selector]. */
  const squares: [string, Rgb, string][] = [
    ["the light green square", green, ".cc-light"],
    ["the dark red square", red, ".cc-dark"],
  ];
  const hex = (rgb: Rgb) =>
    `#${rgb
      .map((v) =>
        Math.round(v * 255)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")}`;

  it("calibrates the perceptual measure against known colors", () => {
    expect(deltaE([0, 0, 0], [1, 1, 1])).toBeCloseTo(1, 6);
    expect(deltaE([0.4, 0.5, 0.6], [0.4, 0.5, 0.6])).toBe(0);
    expect(toOklab([1, 1, 1])[0]).toBeCloseTo(1, 6);
  });

  it("is a green and a red, far enough apart to read as a board", () => {
    // 3.32:1 apart: the rank and file pattern is unmistakable, and the two hues
    // sit at the same lightness band instead of a harsh black-and-white checker.
    expect(contrast(green, red)).toBeGreaterThanOrEqual(2);
    expect(contrast(green, red)).toBeLessThanOrEqual(4.5);
    // The light square really is the green and the dark one the red: the board is
    // Christmas in both halves, not a neutral pair that happens to be separable.
    expect(hueOf(green), "the light square's hue").toBeGreaterThan(120);
    expect(hueOf(green), "the light square's hue").toBeLessThan(180);
    expect(hueOf(red), "the dark square's hue").toBeLessThan(45);
    // The light square is the light one: the two cannot swap and still pass.
    expect(luminance(green)).toBeGreaterThan(luminance(red));
  });

  it.each(squares)("both pieces and their labels read on %s", (where, square, labelOn) => {
    // A piece is its outline (a 1px stroke in the canvas's ink) and its fill; the
    // white piece's near-white fill only carries a light square's edge by its stroke,
    // which is why the stroke, not the fill, is what is held to 3:1 there.
    const whiteFill = board(".cc-white-piece", "fill").rgb;
    const whiteStroke = board(".cc-white-piece", "stroke").rgb;
    const blackFill = board(".cc-black-piece", "fill").rgb;
    const blackStroke = board(".cc-black-piece", "stroke").rgb;
    expect(
      contrast(whiteStroke, square),
      `${where}: the white piece's dark stroke`,
    ).toBeGreaterThanOrEqual(3);
    expect(contrast(blackFill, square), `${where}: the black piece's fill`).toBeGreaterThanOrEqual(
      3,
    );
    expect(
      contrast(blackStroke, square),
      `${where}: the black piece's stroke`,
    ).toBeGreaterThanOrEqual(3);
    // At least one of the two inks defines the piece on this square.
    expect(
      Math.max(contrast(whiteFill, square), contrast(whiteStroke, square)),
    ).toBeGreaterThanOrEqual(3);
    // The corner rank/file label painted on this square.
    expect(
      contrast(board(labelOn, "color").rgb, square),
      `${where}: its corner label`,
    ).toBeGreaterThanOrEqual(3);
  });

  it("keeps the white piece white-on-red, the case the palette change created", () => {
    // The white piece sits on the red square in half the positions: its fill is
    // 4.40:1 there, so the piece is a light shape on red, not just an outline.
    expect(contrast(board(".cc-white-piece", "fill").rgb, red)).toBeGreaterThanOrEqual(3);
  });

  it("keeps last-move and selected readable on both squares, selected the stronger", () => {
    const last = board(".cc-last", "box-shadow");
    const selected = board(".cc-selected", "box-shadow");
    // One gold wash at two strengths: a 35 % amber was almost invisible on the
    // light square (0.06 ΔE), and an amber wash over a red square barely separates.
    expect(last.alpha).toBeLessThan(selected.alpha);
    const whiteStroke = board(".cc-white-piece", "stroke").rgb;
    const blackFill = board(".cc-black-piece", "fill").rgb;
    const wash = (wash: { rgb: Rgb; alpha: number }, square: Rgb) =>
      over(wash.rgb, wash.alpha, square);
    for (const [where, square] of squares) {
      // A wash changes the hue without changing the lightness much, so its
      // visibility is the perceptual distance, not a luminance ratio.
      expect(
        deltaE(wash(last, square), square),
        `${where}: the last-move wash`,
      ).toBeGreaterThanOrEqual(0.08);
      expect(
        deltaE(wash(selected, square), square),
        `${where}: the selected wash`,
      ).toBeGreaterThanOrEqual(0.14);
      expect(
        deltaE(wash(selected, square), wash(last, square)),
        `${where}: selected stands out from last-move`,
      ).toBeGreaterThanOrEqual(0.04);
      // A piece on a highlighted square is still a piece: 4.1:1 or better.
      for (const ink of [
        ["the white piece's stroke", whiteStroke],
        ["the black piece's fill", blackFill],
      ] as [string, Rgb][]) {
        expect(
          contrast(ink[1], wash(last, square)),
          `${where}: ${ink[0]} on the last-move wash`,
        ).toBeGreaterThanOrEqual(3);
        expect(
          contrast(ink[1], wash(selected, square)),
          `${where}: ${ink[0]} on the selected wash`,
        ).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("draws the legal-move dot as an opaque core inside a light halo", () => {
    // The 35 %-alpha dot fell to 1.75:1 on the red square: an opaque core in the
    // board's dark ink plus the light halo is what the lookup marks already do.
    const dot = board(".cc-target", "background");
    const halo = board(".cc-target", "box-shadow");
    expect(dot.alpha).toBe(1);
    expect(halo.alpha).toBeGreaterThan(0.5);
    for (const [where, square] of squares) {
      expect(contrast(dot.rgb, square), `${where}: the dot's core`).toBeGreaterThanOrEqual(3);
      // The dot's halo is what separates it from the dark square.
      expect(
        Math.max(contrast(dot.rgb, square), contrast(over(halo.rgb, halo.alpha, square), square)),
        `${where}: the dot against the square`,
      ).toBeGreaterThanOrEqual(3);
    }
    expect(contrast(over(halo.rgb, halo.alpha, red), red)).toBeGreaterThanOrEqual(3);
  });

  it("edges the capture ring so the gold reads on the light and the red square", () => {
    // A flat ring cannot clear 3:1 on both squares (gold is 1.05:1 on the light
    // here), so the ring is gold with the dark ink around it: the pair reads on both.
    const ring = board(".cc-capture-target", "border");
    const edge = board(".cc-capture-target", "box-shadow");
    expect(edge.alpha).toBe(1);
    expect(contrast(ring.rgb, edge.rgb), "gold against its dark edge").toBeGreaterThanOrEqual(3);
    for (const [where, square] of squares) {
      expect(
        contrast(edge.rgb, square),
        `${where}: the capture ring's dark edge`,
      ).toBeGreaterThanOrEqual(3);
      expect(
        Math.max(contrast(ring.rgb, square), contrast(edge.rgb, square)),
        `${where}: the capture ring against the square`,
      ).toBeGreaterThanOrEqual(3);
    }
    // On the red square the gold itself is the visible band (3.47:1).
    expect(contrast(ring.rgb, red)).toBeGreaterThanOrEqual(3);
  });

  it("focuses a square with a ring that clears 3:1 on both squares", () => {
    // The amber ring it replaced was 1.61:1 on the light square.
    const focus = board(".cc-square:focus-visible", "outline");
    expect(focus.alpha).toBe(1);
    for (const [where, square] of squares)
      expect(contrast(focus.rgb, square), `${where}: the focus ring`).toBeGreaterThanOrEqual(3);
  });

  it.each(scopes)("%s the lookup marks read on both squares", (scope) => {
    // A blue mark on a red square is the collision this palette had to fix: the
    // L0.34 mark was 2.60:1 there. It is a deeper blue now, with the light halo
    // around it, and the looked-up square's fill stays a wash, not a solid.
    const mark = ink(scope, "cc-lookup-mark");
    const halo = ink(scope, "cc-lookup-halo");
    const fill = ink(scope, "cc-lookup-fill");
    for (const [where, square] of squares) {
      expect(contrast(mark.rgb, square), `${where}: the lookup mark`).toBeGreaterThanOrEqual(3);
      const washed = over(fill.rgb, fill.alpha, square);
      expect(deltaE(washed, square), `${where}: the lookup fill`).toBeGreaterThanOrEqual(0.1);
      expect(
        contrast(mark.rgb, washed),
        `${where}: the lookup mark on its fill`,
      ).toBeGreaterThanOrEqual(3);
      expect(
        Math.max(contrast(mark.rgb, square), contrast(over(halo.rgb, halo.alpha, square), square)),
        `${where}: the lookup halo`,
      ).toBeGreaterThanOrEqual(3);
    }
    // The halo is what carries the mark over the dark square's edge.
    expect(contrast(over(halo.rgb, halo.alpha, red), red)).toBeGreaterThanOrEqual(3);
  });

  it.each(scopes)("%s the illegal ring survives on the red square", (scope) => {
    // --cc-illegal-mark was the light theme's --destructive red: 1.02:1 on the red
    // square and 0.07 ΔE from it, i.e. invisible. The deep red clears 3:1 there and
    // stays distinct in hue, and the halo brackets it on the light square.
    const mark = ink(scope, "cc-illegal-mark");
    const halo = ink(scope, "cc-illegal-halo");
    const inkFg = ink(scope, "cc-illegal-fg");
    for (const [where, square] of squares) {
      expect(contrast(mark.rgb, square), `${where}: the illegal mark`).toBeGreaterThanOrEqual(3);
      expect(
        Math.max(contrast(mark.rgb, square), contrast(over(halo.rgb, halo.alpha, square), square)),
        `${where}: the illegal ring against the square`,
      ).toBeGreaterThanOrEqual(3);
    }
    expect(
      deltaE(mark.rgb, red),
      "the mark is distinct from the red square",
    ).toBeGreaterThanOrEqual(0.2);
    // The caption writes light text on the mark.
    expect(contrast(inkFg.rgb, mark.rgb)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(over(halo.rgb, halo.alpha, red), red)).toBeGreaterThanOrEqual(3);
    // The ring is drawn in three bands: halo, mark, halo (index.css).
    const bands = boardDecl(".cc-illegal-ring", "box-shadow");
    expect(bands.match(/var\(--cc-illegal-(?:halo|mark)\)/g)).toEqual([
      "var(--cc-illegal-halo)",
      "var(--cc-illegal-mark)",
      "var(--cc-illegal-halo)",
    ]);
  });

  it("keeps the lookup and illegal marks one value in both themes", () => {
    // They sit on the fixed board, so a per-theme value would be a drift bug.
    for (const name of ["cc-lookup-mark", "cc-lookup-halo", "cc-lookup-fill"]) {
      expect(declaredValue(".dark", name), name).toBe(declaredValue(":root", name));
    }
    for (const name of ["cc-illegal-mark", "cc-illegal-halo", "cc-illegal-fg"]) {
      expect(declaredValue(".dark", name), name).toBe(declaredValue(":root", name));
    }
  });

  it("draws the canvas board in the same palette as the DOM board", () => {
    // board-canvas.ts draws the share PNG and every video frame on an OffscreenCanvas
    // in a worker, so it cannot read the CSS: its hexes are pinned to the squares and
    // the marks here, so the two boards cannot drift apart.
    const canvas = readFileSync(
      resolve(import.meta.dirname, "../components/chess/board-canvas.ts"),
      "utf8",
    );
    expect(canvas).toContain(`light: "${hex(green)}"`);
    expect(canvas).toContain(`dark: "${hex(red)}"`);
    expect(canvas).toContain(`illegal: "${hex(ink(":root", "cc-illegal-mark").rgb)}"`);
    expect(canvas).toContain(`lookup: "${hex(ink(":root", "cc-lookup-mark").rgb)}"`);
    const gold = board(".cc-last", "box-shadow");
    expect(canvas).toContain(
      `lastMove: "rgba(${gold.rgb.map((v) => Math.round(v * 255)).join(", ")}, ${gold.alpha})"`,
    );
  });

  it("measures the retired palette as failing, so the checks discriminate", () => {
    // The old dark square (a muted green) left the black piece at 2.83:1.
    const oldDark = oklchToSrgb(0.49, 0.055, 160);
    expect(contrast(board(".cc-black-piece", "fill").rgb, oldDark)).toBeLessThan(3);
    // The old cream square and the old amber focus ring, 1.61:1 on it.
    expect(contrast(oklchToSrgb(0.75, 0.2, 80), oklchToSrgb(0.86, 0.026, 100))).toBeLessThan(3);
    // The 35 %-alpha legal-move dot composited onto the red square.
    expect(contrast(over(oklchToSrgb(0.2, 0.04, 170), 0.35, red), red)).toBeLessThan(3);
    // The old --destructive illegal mark on the red square.
    expect(contrast(oklchToSrgb(0.577, 0.245, 27.325), red)).toBeLessThan(1.2);
    // The old L0.34 lookup mark on the red square.
    expect(contrast(oklchToSrgb(0.34, 0.14, 262), red)).toBeLessThan(3);
    // The old 35 % amber last-move wash on the light green square.
    const oldWash = over(oklchToSrgb(0.82, 0.15, 95), 0.35, green);
    expect(deltaE(oldWash, green)).toBeLessThan(0.08);
  });
});
