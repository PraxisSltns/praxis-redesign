/** BUYING_OPEN: off by default; off, Save leads and nothing offers to buy; on, Check out is as it was. */
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { BUYING_OPEN, buyingOpen } from "../../../core/config";
import type { Piece } from "../../../shared/catalog";
import { LookActions } from "../LookActions";
import { PiecesSheet, sourceLine } from "../PiecesSheet";

const CLOSED = /Buying isn’t open yet/;
const piece = (over: Partial<Piece> = {}): Piece => ({ id: "p1", slot: "top", name: "Knit polo", vendor: "Maison Example", price: 120, ...over }) as Piece;

const none = () => {};
const row = (buyingOpen?: boolean, over: { saved?: boolean; count?: number } = {}) =>
  renderToStaticMarkup(<LookActions count={over.count ?? 4} total={600} saved={over.saved ?? false} onSave={none} onPieces={none} onShare={none} onRestyle={none} buyingOpen={buyingOpen} />);
/** The label of the filled main button. */
const main = (html: string) => /<button[^>]*a-primary[^>]*>(.*?)<\/button>/.exec(html)?.[1];

const sheet = (buyingOpen?: boolean, p: Piece = piece()) =>
  renderToStaticMarkup(
    <PiecesSheet
      open
      onClose={none}
      look={{ id: "l1", pieces: [p] } as Parameters<typeof PiecesSheet>[0]["look"]}
      selection={{ isChosen: () => true, toggle: none, chosen: [p], total: p.price, sizeOf: () => undefined, setSize: none }}
      buyingOpen={buyingOpen}
    />,
  );

describe("the flag", () => {
  it.each([
    [undefined, false],
    ["", false],
    ["false", false],
    ["1", false],
    ["true", true],
  ])("VITE_BUYING_OPEN=%j gives %s", (value, expected) => {
    expect(buyingOpen(value)).toBe(expected);
  });

  it("is off by default, on the results and in the sheet", () => {
    expect(BUYING_OPEN).toBe(false);
    expect(row()).toBe(row(false));
    expect(sheet()).toBe(sheet(false));
  });
});

describe("while buying is closed", () => {
  it("leads with Save, with the pieces as a quiet second and no Check out", () => {
    const html = row(false);
    expect(main(html)).toBe("Save this look");
    expect(html.match(/a-primary/g)).toHaveLength(1);
    expect(html).toMatch(/a-secondary[^>]*>See the pieces</);
    expect(html).not.toMatch(/Check out|\$600/);
    expect(main(row(false, { saved: true }))).toBe("Saved");
  });

  it("opens a sheet with no dead button, saying where the pieces come from", () => {
    const html = sheet(false);
    expect(html).not.toMatch(CLOSED);
    expect(html).not.toMatch(/a-primary|disabled/);
    expect(html).toContain('aria-label="The pieces"');
    expect(html).toContain(sourceLine([piece()]));
  });

  it("names the stores of listed pieces, and says so when some are examples", () => {
    const a = piece({ vendor: "A", priceStatus: "live" });
    const b = piece({ vendor: "B", priceStatus: "live" });
    expect(sourceLine([a, a])).toBe("These pieces come from A.");
    expect(sourceLine([a, b])).toBe("These pieces come from A and B.");
    expect(sourceLine([a, piece()])).toBe("These pieces come from A, with examples from my sample collection.");
    expect(sourceLine([piece()])).toBe("Example pieces from my sample collection.");
  });
});

describe("once buying opens", () => {
  it("leads with Check out and its total, and Save is quiet", () => {
    const html = row(true);
    expect(main(html)).toMatch(/^Check out.*\$600/);
    expect(html).toMatch(/a-tertiary[^>]*>Save</);
    expect(html).not.toMatch(/See the pieces/);
  });

  it("keeps the sheet's own answer for a piece with nowhere to buy it", () => {
    expect(sheet(true)).toMatch(CLOSED);
    expect(sheet(true)).toContain('aria-label="Check out"');
  });
});
