/**
 * The results' action row. While buying is closed (BUYING_OPEN in src/core/config.ts) Save leads and
 * the pieces are there to look at; once it opens, Check out leads with its total, and Save is quiet.
 */
import { BUYING_OPEN } from "../../core/config";
import { money } from "../lib/looks";
import { PrimaryButton, QuietButton, TextButton } from "./controls";
import { CHECKOUT_REASON_ID } from "./LookDetails";

interface Props {
  /** How many pieces are ticked, and what they come to. */
  count: number;
  total: number;
  saved: boolean;
  onSave: () => void;
  onPieces: () => void;
  onShare: () => void;
  onRestyle: () => void;
  buyingOpen?: boolean;
}

export function LookActions({ count, total, saved, onSave, onPieces, onShare, onRestyle, buyingOpen = BUYING_OPEN }: Props) {
  const none = count === 0;
  const reason = none ? CHECKOUT_REASON_ID : undefined;
  const share = <TextButton onClick={onShare}>Share</TextButton>;
  const restyle = (
    <TextButton onClick={onRestyle} aria-label="Restyle, change an answer">
      Restyle
      <span className="hint">Change an answer</span>
    </TextButton>
  );

  if (buyingOpen)
    return (
      <>
        <PrimaryButton onClick={onPieces} disabled={none} aria-describedby={reason}>
          Check out
          {none ? null : <span className="hint">{money(total)}</span>}
        </PrimaryButton>
        {share}
        <TextButton onClick={onSave} disabled={saved}>
          {saved ? "Saved" : "Save"}
        </TextButton>
        {restyle}
      </>
    );

  return (
    <>
      {/* On a phone the two share one row, so the bar never grows past two. */}
      <div className="flex w-full gap-2 lg:w-auto">
        <PrimaryButton className="flex-1 lg:flex-none" onClick={onSave} disabled={saved}>
          {saved ? "Saved" : "Save this look"}
        </PrimaryButton>
        <QuietButton className="flex-1 lg:flex-none" onClick={onPieces} disabled={none} aria-describedby={reason}>
          See the pieces
        </QuietButton>
      </div>
      {share}
      {restyle}
    </>
  );
}
