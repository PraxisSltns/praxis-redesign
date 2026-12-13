/**
 * The drawings an avatar job made, as a row of prints beside the big one (the same prints as the looks'
 * thumbnails). One is chosen at a time; the big print shows it. Each is named by its number: they are
 * drawings made from his selfie, never called his body.
 */
import type { AvatarCandidate } from "../../core/adapters/jobsHttp";

interface Props {
  candidates: readonly AvatarCandidate[];
  selected: number;
  onSelect: (candidate: number) => void;
  /** Stacked beside the print (a phone), or a row under the words (a desktop). */
  vertical?: boolean;
}

export function CandidatePicker({ candidates, selected, onSelect, vertical = true }: Props) {
  return (
    <div role="radiogroup" aria-label="The drawings" className={vertical ? "a-thumbs a-thumbs-vertical" : "a-thumbs a-thumbs-start"}>
      {candidates.map((c, i) => {
        const active = c.candidate === selected;
        return (
          <button
            key={c.candidate}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={`Drawing ${i + 1} of ${candidates.length}${active ? ", shown" : ""}`}
            className={active ? "a-thumb is-active" : "a-thumb"}
            onClick={() => onSelect(c.candidate)}
          >
            <img src={c.image} alt="" draggable={false} className="a-transition" />
            <span className="a-thumb-label a-transition" aria-hidden="true">
              {i + 1}
            </span>
          </button>
        );
      })}
    </div>
  );
}
