import chessEn from "@locales/en-US/chess.json";
import i18next from "i18next";
import { describe, expect, it } from "vitest";
import { BOARD_COLORS, type Canvas2D, MARK_COLORS } from "../board-canvas";
import { moveMotion } from "../board-motion";
import { recordPieces } from "../piece-recorder.test-support";
import { videoFixtureGame, videoIllegalFixtureGame } from "./video-fixture";
import { drawFrame, frameLayout, motionGhosts, wrapText } from "./video-frame";
import { buildVideoPlan, defaultVideoOptions, type FrameState } from "./video-plan";

const i18n = i18next.createInstance();
await i18n.init({
  lng: "en",
  resources: { en: { chess: chessEn } },
  interpolation: { escapeValue: false },
});
const t = i18n.getFixedT("en", "chess") as unknown as (
  key: string,
  params?: Record<string, string | number>,
) => string;

/** Records fillText calls; measures 10 px per character. */
function recordingContext() {
  const texts: string[] = [];
  const rects: Array<[number, number, number, number, string]> = [];
  const state: Record<string, unknown> = { fillStyle: "" };
  const ctx = new Proxy(state, {
    get(target, key: string) {
      if (key === "fillText") return (text: string) => texts.push(text);
      if (key === "fillRect")
        return (x: number, y: number, w: number, h: number) =>
          rects.push([x, y, w, h, String(target.fillStyle)]);
      if (key === "measureText")
        return (text: string) => ({
          width: text.length * 10,
          actualBoundingBoxLeft: 0,
          actualBoundingBoxRight: 10,
          actualBoundingBoxAscent: 10,
          actualBoundingBoxDescent: 0,
        });
      if (key in target) return target[key];
      return () => undefined;
    },
    set(target, key: string, value) {
      target[key] = value;
      return true;
    },
  }) as unknown as Canvas2D;
  return { ctx, texts, rects };
}

function fontRecordingContext() {
  const { ctx } = recordingContext();
  const drawn: { text: string; font: string; x: number; y: number }[] = [];
  const spy = new Proxy(ctx as object, {
    get(target, key: string) {
      if (key === "fillText")
        return (text: string, x: number, y: number) =>
          drawn.push({ text, font: String(Reflect.get(target, "font")), x, y });
      if (key === "measureText")
        return (text: string) => ({
          width:
            text.length *
            Number(/(\d+)px/.exec(String(Reflect.get(target, "font")))?.[1] ?? 0) *
            0.5,
          actualBoundingBoxLeft: 0,
          actualBoundingBoxRight: 10,
          actualBoundingBoxAscent: 10,
          actualBoundingBoxDescent: 0,
        });
      return Reflect.get(target, key);
    },
    set(target, key, value) {
      return Reflect.set(target, key, value);
    },
  }) as Canvas2D;
  return { ctx: spy, drawn };
}

const plan = buildVideoPlan(videoFixtureGame(), defaultVideoOptions(videoFixtureGame()), t);
const scene = (i: number) => plan.scenes[i]?.state as FrameState;

describe("drawFrame", () => {
  const banner = {
    headline: "White forfeited: 3 rejected moves (2 ran out of space)",
    detail: "d4; not a move in UCI notation",
  };
  const final = () => scene(plan.scenes.length - 1);

  it("shrinks the square result banner to show the complete text", () => {
    const { ctx, drawn } = fontRecordingContext();
    drawFrame(ctx, frameLayout("square"), { ...final(), banner });
    const text = drawn.filter((item) => item.x === 70 && item.y >= 948);
    const headline = text.filter((item) => item.font.startsWith("bold"));
    expect(text.every((item) => !item.text.endsWith("…"))).toBe(true);
    expect(headline.map((item) => item.text).join(" ")).toBe(banner.headline);
    // At 0.5em per character the headline first fits one line at scale 0.84
    // (33px, detail 20px): 39 and 36px need two lines, too tall with the detail.
    expect(headline.map((item) => item.font)).toEqual([expect.stringMatching(/^bold 33px /)]);
    expect(text.filter((item) => !item.font.startsWith("bold"))).toEqual([
      expect.objectContaining({ text: banner.detail, font: expect.stringMatching(/^20px /) }),
    ]);
  });

  it("keeps the landscape headline at its original size", () => {
    const { ctx, drawn } = fontRecordingContext();
    drawFrame(ctx, frameLayout("landscape"), { ...final(), banner });
    const headline = drawn.filter((item) => item.x === 1162 && item.font.startsWith("bold"));
    expect(headline.map((item) => item.text).join(" ")).toBe(banner.headline);
    expect(headline.every((item) => item.font.includes("48px"))).toBe(true);
  });

  it("shrinks a long square title to avoid ellipsis", () => {
    const { ctx, drawn } = fontRecordingContext();
    const longTitle = "E2E5 G R5 cap64 ds-flash vs nano";
    drawFrame(ctx, frameLayout("square"), { ...final(), title: longTitle });
    const titleDraw = drawn.find((item) => item.x === 48 && item.y === 96);
    expect(titleDraw?.text).toBe(longTitle);
    expect(titleDraw?.font).not.toMatch(/^bold 44px /);
  });

  it("ellipsizes an impossible square banner inside its box", () => {
    const { ctx, drawn } = fontRecordingContext();
    const layout = frameLayout("square");
    drawFrame(ctx, layout, {
      ...final(),
      banner: { headline: "headline ".repeat(100), detail: "detail ".repeat(100) },
    });
    const text = drawn.filter((item) => item.x === 70 && item.y >= layout.bubble.y);
    expect(text.some((item) => item.text.endsWith("…"))).toBe(true);
    expect(text.length).toBeLessThanOrEqual(4);
    expect(text.every((item) => item.y < layout.bubble.y + layout.bubble.height)).toBe(true);
  });

  it("shrinks rejected captions before falling back to an ellipsis", () => {
    const caption = "rejected ".repeat(15).trim();
    const illegal = { caption, speaker: "White", squares: [], flash: null } satisfies NonNullable<
      FrameState["illegal"]
    >;
    const { ctx, drawn } = fontRecordingContext();
    drawFrame(ctx, frameLayout("square"), { ...final(), banner: null, illegal });
    const text = drawn.filter((item) => item.x === 70 && item.y > 980);
    expect(text.map((item) => item.text).join(" ")).toBe(caption);
    // Three lines at 28px; two at 26px (scale 0.92), the first size that fits.
    expect(text.map((item) => item.font)).toEqual([
      expect.stringMatching(/^bold 26px /),
      expect.stringMatching(/^bold 26px /),
    ]);
    const impossible = fontRecordingContext();
    drawFrame(impossible.ctx, frameLayout("square"), {
      ...final(),
      banner: null,
      illegal: { ...illegal, caption: "rejected ".repeat(100) },
    });
    expect(impossible.drawn.some((item) => item.x === 70 && item.text.endsWith("…"))).toBe(true);
  });
  it("clips every wrapped text block to its box", () => {
    const { ctx } = recordingContext();
    const calls: string[] = [];
    const spy = new Proxy(ctx as object, {
      get(target, key: string) {
        if (key === "clip" || key === "save" || key === "restore") return () => calls.push(key);
        return Reflect.get(target, key);
      },
      set(target, key, value) {
        return Reflect.set(target, key, value);
      },
    }) as Canvas2D;
    // Each piece is drawn inside its own save/restore with no clip; only the clipped
    // text blocks count here.
    const clips = () => calls.join(" ").replaceAll("save restore", "").split(" ").filter(Boolean);
    drawFrame(spy, frameLayout("square"), scene(2));
    // Title and remark; each clip sits between a save and a restore.
    expect(clips()).toEqual(["save", "clip", "restore", "save", "clip", "restore"]);
    calls.length = 0;
    drawFrame(spy, frameLayout("square"), scene(plan.scenes.length - 1));
    expect(clips()).toEqual(["save", "clip", "restore", "save", "clip", "restore"]);
    calls.length = 0;
    drawFrame(spy, frameLayout("square"), scene(0));
    expect(clips()).toEqual(["save", "clip", "restore"]);
  });

  it("draws the title, both players with clocks, the move and the remark as plain text", () => {
    const { ctx, texts } = recordingContext();
    drawFrame(ctx, frameLayout("landscape"), scene(2));
    expect(texts).toContain("Fixture: Scholar's mate");
    expect(texts).toContain("White · GPT-4.1 Nano");
    expect(texts).toContain("Black · GPT-4.1 Mini");
    expect(texts).toContain("1:56");
    expect(texts).toContain("1. e4");
    expect(texts.join(" ")).toContain("“Center first. <b>Obviously</b>.”");
    expect(texts).toContain("+0.3");
  });

  it("draws all 32 pieces centred on their squares, White's light and Black's dark", () => {
    const { ctx, texts } = recordingContext();
    const { spy, pieces } = recordPieces(ctx);
    const layout = frameLayout("square");
    drawFrame(spy, layout, scene(1));
    expect(pieces).toHaveLength(32);
    const { x, y, square } = layout.board;
    for (const piece of pieces) {
      expect(piece.width).toBe(square);
      expect(piece.height).toBe(square);
      const file = (piece.cx - x - square / 2) / square;
      const row = (piece.cy - y - square / 2) / square;
      expect(Number.isInteger(file) && Number.isInteger(row)).toBe(true);
      expect(piece.fill).toBe(row >= 6 ? BOARD_COLORS.whitePiece : BOARD_COLORS.ink);
    }
    // White's eight pawns on rank 2 are light (an emoji pawn would ignore the fill).
    const pawns = pieces.filter((piece) => piece.type === "p" && piece.cy > y + square * 6);
    expect(pawns).toHaveLength(8);
    expect(pawns.every((pawn) => pawn.fill === BOARD_COLORS.whitePiece)).toBe(true);
    expect(texts.some((text) => /[\u2654-\u265F]/u.test(text))).toBe(false);
  });

  it("highlights the last move's squares", () => {
    const { ctx, rects } = recordingContext();
    drawFrame(ctx, frameLayout("square"), scene(2));
    const { x, y, square } = frameLayout("square").board;
    const highlighted = rects.filter((r) => r[4] === BOARD_COLORS.lastMove);
    // e2 and e4: file e = 4, ranks 2 and 4 → rows 6 and 4.
    expect(highlighted.map((r) => [r[0], r[1]])).toEqual([
      [x + 4 * square, y + 4 * square],
      [x + 4 * square, y + 6 * square],
    ]);
  });

  it("ends with the result banner and no remark", () => {
    const { ctx, texts } = recordingContext();
    drawFrame(ctx, frameLayout("square"), scene(plan.scenes.length - 1));
    expect(texts).toContain("Checkmate: White wins");
    expect(texts.join(" ")).not.toContain("Good game");
  });

  it("draws the title card", () => {
    const { ctx, texts } = recordingContext();
    drawFrame(ctx, frameLayout("square"), scene(0));
    expect(texts).toEqual(
      expect.arrayContaining([
        "COCKPIT CHESS",
        "White · GPT-4.1 Nano",
        "vs",
        "Black · GPT-4.1 Mini",
      ]),
    );
  });
});

describe("motion frames", () => {
  const struggle = buildVideoPlan(
    videoIllegalFixtureGame(),
    defaultVideoOptions(videoIllegalFixtureGame()),
    t,
  );
  const attempt = struggle.scenes[3];
  const motion = attempt?.motion as NonNullable<NonNullable<typeof attempt>["motion"]>;

  it("poses the pieces from the frame number alone, landing on the last motion frame", () => {
    expect(motionGhosts(motion, 0)).toEqual(motionGhosts(motion, 0));
    const first = motionGhosts(motion, 0)[0];
    // g1 is file 6, row 7; the knight leaves it towards e5 (file 4, row 3).
    expect(first?.file).toBeLessThanOrEqual(6);
    expect(first?.file).toBeGreaterThan(5.5);
    const out = motionGhosts(motion, Math.round(motion.frames * 0.22) - 1)[0];
    expect(out?.file).toBeCloseTo(4, 0);
    expect(out?.row).toBeCloseTo(3, 0);
    expect(motionGhosts(motion, motion.frames - 1)[0]).toMatchObject({ file: 6, row: 7, alpha: 1 });
  });

  it("draws the red rings, the caption with the model, and hides the piece in motion", () => {
    const { ctx, texts } = recordingContext();
    const strokes: string[] = [];
    const order: string[] = [];
    const spy = new Proxy(ctx as object, {
      get(target, key: string) {
        if (key === "strokeRect")
          return () => {
            const style = String(Reflect.get(target, "strokeStyle"));
            strokes.push(style);
            if (style === MARK_COLORS.illegal) order.push("ring");
          };
        if (key === "fillText")
          return (text: string) => {
            texts.push(text);
            order.push(text);
          };
        return Reflect.get(target, key);
      },
      set(target, key, value) {
        return Reflect.set(target, key, value);
      },
    }) as Canvas2D;
    const recorded = recordPieces(spy);
    drawFrame(recorded.spy, frameLayout("square"), attempt?.state as FrameState, motion, 3);
    expect(texts).toContain("White tried Ng1-e5: not a legal move");
    expect(texts).toContain("White · GPT-4.1 Nano");
    // Both squares ringed in red.
    expect(strokes.filter((style) => style === MARK_COLORS.illegal)).toHaveLength(2);
    // g1's file label is drawn once, over the rings, so the ring does not cover it.
    expect(order.filter((text) => text === "g")).toHaveLength(1);
    expect(order.indexOf("g")).toBeGreaterThan(order.lastIndexOf("ring"));
    // Unringed squares keep their label under everything (drawn with the squares).
    expect(order.indexOf("f")).toBeLessThan(order.indexOf("ring"));
    // 32 pieces: the knight is drawn once, as the ghost, not also on g1.
    expect(recorded.pieces).toHaveLength(32);
    const still = recordPieces(recordingContext().ctx);
    drawFrame(still.spy, frameLayout("square"), attempt?.state as FrameState);
    expect(still.pieces).toHaveLength(32);
  });

  it("draws a lookup's dots and a counter for a long run", () => {
    const { ctx } = recordingContext();
    const arcs: number[] = [];
    const spy = new Proxy(ctx as object, {
      get(target, key: string) {
        if (key === "arc") return (_x: number, _y: number, r: number) => arcs.push(r);
        return Reflect.get(target, key);
      },
      set(target, key, value) {
        return Reflect.set(target, key, value);
      },
    }) as Canvas2D;
    drawFrame(spy, frameLayout("square"), struggle.scenes[2]?.state as FrameState);
    expect(arcs).toHaveLength(2);
    const burst = struggle.scenes.find((s) => s.state.illegal?.caption.startsWith("+13"));
    const counter = recordingContext();
    drawFrame(counter.ctx, frameLayout("landscape"), burst?.state as FrameState);
    expect(counter.texts).toContain("+13 more illegal attempts");
  });
});

describe("motion positions", () => {
  /** Records each piece drawn with where its centre lands. */
  function pieceContext() {
    const { spy, pieces } = recordPieces(recordingContext().ctx);
    return { spy, glyphs: pieces };
  }
  const layout = frameLayout("square");
  const centre = (square: string) => ({
    cx: layout.board.x + (square.charCodeAt(0) - 97 + 0.5) * layout.board.square,
    cy: layout.board.y + (8 - Number(square[1]) + 0.5) * layout.board.square,
  });

  it("slides the pawn of a promotion along its path and shows the new piece once it lands", () => {
    const before = "4k3/P7/8/8/8/8/8/4K3 w - - 0 1";
    const after = "Q3k3/8/8/8/8/8/8/4K3 b - - 0 1";
    const slide = moveMotion(before, "a7a8q", 0) as NonNullable<ReturnType<typeof moveMotion>>;
    const motion = { frames: 7, ghosts: slide.ghosts, hide: slide.hide };
    const state = { ...scene(2), fen: after, lastMove: "a7a8q", remark: null };
    const path = [0, 3, 6].map((frame) => {
      const { spy, glyphs } = pieceContext();
      drawFrame(spy, layout, state, motion, frame);
      return glyphs;
    });
    for (const glyphs of path) {
      // The pawn is in motion; the queen on a8 waits; the kings stay put.
      expect(glyphs.map((g) => g.type).sort()).toEqual(["k", "k", "p"]);
    }
    const pawn = path.map(
      (glyphs) => glyphs.find((g) => g.type === "p") as { cx: number; cy: number },
    );
    const a7 = centre("a7");
    const a8 = centre("a8");
    expect(pawn[0]?.cx).toBeCloseTo(a7.cx);
    expect(pawn[0]?.cy).toBeLessThan(a7.cy);
    expect(pawn[0]?.cy).toBeGreaterThan(pawn[1]?.cy ?? 0);
    expect(pawn[2]).toMatchObject({ cx: expect.closeTo(a8.cx), cy: expect.closeTo(a8.cy) });
    // The still frame: the queen on a8, no pawn.
    const { spy, glyphs } = pieceContext();
    drawFrame(spy, layout, state);
    expect(glyphs.find((g) => g.type === "q")).toMatchObject({
      cx: expect.closeTo(a8.cx),
      cy: expect.closeTo(a8.cy),
    });
    expect(glyphs.some((g) => g.type === "p")).toBe(false);
  });

  it("takes an illegal knight to the square it tried and back to its own", () => {
    const struggle = buildVideoPlan(
      videoIllegalFixtureGame(),
      defaultVideoOptions(videoIllegalFixtureGame()),
      t,
    );
    const attempt = struggle.scenes[3] as NonNullable<(typeof struggle.scenes)[number]>;
    const motion = attempt.motion as NonNullable<typeof attempt.motion>;
    const knightAt = (frame: number) => {
      const { spy, glyphs } = pieceContext();
      drawFrame(spy, layout, attempt.state, motion, frame);
      // The ghost is drawn last, over the board.
      return glyphs.at(-1);
    };
    const out = knightAt(Math.round(motion.frames * 0.26));
    expect(out).toMatchObject({ type: "n" });
    expect(Math.abs((out?.cx ?? 0) - centre("e5").cx)).toBeLessThan(layout.board.square * 0.12);
    expect(out?.cy).toBeCloseTo(centre("e5").cy);
    expect(knightAt(motion.frames - 1)).toMatchObject({
      cx: expect.closeTo(centre("g1").cx),
      cy: expect.closeTo(centre("g1").cy),
    });
  });
});

describe("text helpers", () => {
  const measure = (text: string) => text.length * 10;
  it("wraps words and ellipsizes the last allowed line", () => {
    expect(wrapText(measure, "aa bb cc dd", 50, 3)).toEqual(["aa bb", "cc dd"]);
    expect(wrapText(measure, "aa bb cc dd ee ff", 50, 2)).toEqual(["aa bb", "cc d…"]);
  });
  it("splits a word longer than the line", () => {
    expect(wrapText(measure, "abcdefghij", 40, 5)).toEqual(["abcd", "efgh", "ij"]);
  });
  it("never splits an emoji or a joined sequence", () => {
    const coder = "\u{1F469}\u200d\u{1F4BB}";
    const perGrapheme = (text: string) => [...new Intl.Segmenter().segment(text)].length * 10;
    expect(wrapText(perGrapheme, coder.repeat(5), 20, 5)).toEqual([
      coder.repeat(2),
      coder.repeat(2),
      coder,
    ]);
    expect(wrapText(perGrapheme, `${coder.repeat(3)} x`, 20, 1)).toEqual([`${coder}…`]);
  });
  it("replaces a single grapheme wider than the line with an ellipsis", () => {
    const family = ["\u{1F468}", "\u{1F469}", "\u{1F467}", "\u{1F466}"].join("\u200d");
    // Measured as 4 glyphs wide each, wider than the 30 px line.
    const wide = (text: string) =>
      [...new Intl.Segmenter().segment(text)].reduce(
        (n, g) => n + (g.segment === family ? 40 : 10),
        0,
      );
    expect(wrapText(wide, `${family}${family} ok`, 30, 3)).toEqual(["……", "ok"]);
    for (const line of wrapText(wide, family.repeat(6), 30, 2)) {
      expect(wide(line)).toBeLessThanOrEqual(30);
    }
  });
  it("stays bounded on a 500-character word", () => {
    const lines = wrapText(measure, "x".repeat(500), 50, 2);
    expect(lines).toEqual(["xxxxx", "xxxx…"]);
  });
});
