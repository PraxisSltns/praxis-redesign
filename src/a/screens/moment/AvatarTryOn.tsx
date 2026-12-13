/**
 * See it on me with the AI engine on (VITE_TRYON_ADAPTER=http): his approved avatar is dressed in the look
 * chosen on the results, by a try-on job on the server (src/core/tryonJob.ts).
 *
 *   checking   is there an approved avatar?
 *   no avatar  make one first (the avatar page)
 *   ready      his avatar, and Dress my avatar
 *   running    progress stage by stage (the trousers, the shirt, the jacket, the shoes, the place and the
 *              light, a last check), with Stop
 *   result     the picture: beside the look's details on desktop, full width on a phone
 *   stopped    Start again
 *   failed     the words for its code, and only the way forward that code allows (tryonJob.ts)
 *
 * A drawn body is never called his own: the face is based on his selfie, the body drawn from the build and
 * height he chose. No photo is taken here.
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { Navigate } from "react-router-dom";
import { track } from "../../../core/analytics";
import { BUYING_OPEN } from "../../../core/config";
import { newId } from "../../../core/ids";
import { tryOnPieces } from "../../../core/tryonReady";
import {
  avatarPicture,
  avatarWords,
  dressAvatar,
  errorCopy,
  loadAvatar,
  plannedStages,
  retryFrom,
  stageLines,
  tryOnJobReducer,
  type TryOnJobState,
} from "../../../core/tryonJob";
import type { TryOnPiece } from "../../../core/vision";
import { useJourney } from "../../lib/journeyContext";
import { forOccasion, resolveFromResponse } from "../../lib/looks";
import { usePieceSelection, type PieceSelection } from "../../lib/selection";
import { momentSpine } from "../../lib/spine";
import { useStylingResponse, useStylingSpec } from "../../lib/styling";
import { Caption, LinkButton, PrimaryButton, QuietButton, TextButton } from "../../ui/controls";
import { Frame } from "../../ui/Frame";
import { LookDetails } from "../../ui/LookDetails";
import { PiecesSheet } from "../../ui/PiecesSheet";
import { Stage } from "../../ui/Stage";
import type { Look } from "../../../shared/catalog";

export interface Links {
  back: string;
  avatar: string;
  signIn: string;
}
export interface Handlers {
  start: () => void;
  stop: () => void;
  retry: () => void;
  pieces: () => void;
}

const note = (text: string) => (
  <p className="a-print-note" aria-hidden="true">
    {text}
  </p>
);

/** The stages, done, now and to come; the one in progress is read out as it changes. */
function Progress({ state }: { state: Extract<TryOnJobState, { step: "running" }> }) {
  const lines = stageLines(state.stages);
  const now = lines.find((l) => l.state === "now");
  return (
    <>
      <ol aria-label="Progress" className="mt-6 flex flex-col gap-3">
        {lines.map((l) => (
          <li key={l.name} aria-current={l.state === "now" ? "step" : undefined} className="flex items-center gap-3 text-[15px] leading-6">
            <span aria-hidden="true" className="a-step-dot" data-state={l.state} />
            <span className={l.state === "next" ? "text-[var(--muted)]" : l.state === "now" ? "font-medium" : ""}>{l.label}</span>
            <span className="sr-only">{l.state === "done" ? ", done" : l.state === "now" ? ", in progress" : ", to come"}</span>
          </li>
        ))}
      </ol>
      <p role="status" className="sr-only">
        {now ? `${now.label}, in progress.` : "Starting."}
      </p>
    </>
  );
}

/**
 * What each state shows: the picture, the words and the buttons. Pure, so every state can be drawn in a test.
 * `now` is the clock, for the minute a busy service asks him to wait.
 */
export function tryOnJobParts(
  state: TryOnJobState,
  ctx: { look: Look; forThe: string; reduced: boolean; avatarImage: string | null; links: Links; on: Handlers; now: number; details: (caption: string) => ReactNode; chosen: number },
): { canvas: ReactNode; content: ReactNode; actions: ReactNode; band: "looks" | "result" } {
  const { look, forThe, reduced, avatarImage, links, on, now } = ctx;
  const eyebrow = <p className="a-label mb-3 text-[var(--muted)]">See it on me</p>;
  const lookOnModel = <Frame image={look.image} alt={`${look.title} ${forThe}, on a model`} reduced={reduced} overlay={note("The look you chose, on a model")} />;
  const avatarFrame = avatarImage ? <Frame image={avatarImage} alt="Your avatar" reduced={reduced} overlay={note("Your avatar")} /> : lookOnModel;
  const back = (variant: "primary" | "tertiary" = "tertiary") => (
    <LinkButton to={links.back} variant={variant}>
      Back to your looks
    </LinkButton>
  );
  const seePieces = (
    <TextButton onClick={on.pieces} disabled={ctx.chosen === 0}>
      {BUYING_OPEN ? "Check out" : "See the pieces"}
    </TextButton>
  );
  const row = (...items: ReactNode[]) => <div className="flex flex-wrap items-center gap-2">{items}</div>;

  switch (state.step) {
    case "checking":
      return {
        canvas: lookOnModel,
        band: "looks",
        actions: null,
        content: (
          <>
            {eyebrow}
            <p role="status" className="a-display">
              Finding your avatar.
            </p>
          </>
        ),
      };

    case "no_avatar":
      return {
        canvas: lookOnModel,
        band: "looks",
        content: (
          <>
            {eyebrow}
            <h1 className="a-display">Make your avatar first.</h1>
            <p className="mt-4 max-w-[40ch] leading-6">See it on me dresses your avatar: a full-length picture I draw once from a selfie and the build and height you choose. Make it, then come back to the {look.title} look.</p>
          </>
        ),
        actions: row(
          <LinkButton key="a" to={links.avatar} variant="primary">
            Make my avatar
          </LinkButton>,
          <span key="b">{back()}</span>,
        ),
      };

    case "ready":
      return {
        canvas: avatarFrame,
        band: "looks",
        content: (
          <>
            {eyebrow}
            <h1 className="a-display">See this look on you.</h1>
            <p className="mt-4 max-w-[40ch] leading-6">I’ll dress your avatar in the {look.title} look and set it in the place and the light you chose. It takes about a minute.</p>
            <Caption className="mt-4 max-w-[40ch]">{avatarWords(state.avatar)}</Caption>
          </>
        ),
        actions: row(
          <PrimaryButton key="a" onClick={on.start}>
            Dress my avatar
          </PrimaryButton>,
          <span key="b">{back()}</span>,
        ),
      };

    case "running":
      return {
        canvas: avatarFrame,
        band: "looks",
        content: (
          <>
            {eyebrow}
            <h1 className="a-display">Dressing your avatar.</h1>
            <Progress state={state} />
            <Caption className="mt-6 max-w-[40ch]">This takes about a minute. Stop it whenever you like; nothing more is made.</Caption>
          </>
        ),
        actions: <QuietButton onClick={on.stop}>Stop</QuietButton>,
      };

    case "result": {
      const words = avatarWords(state.avatar);
      return {
        // Nothing is laid over the picture, so no caption sits on his face: the words go under the title.
        canvas: <Frame image={state.image} alt={`Your avatar in the ${look.title} look ${forThe}`} reduced={reduced} book />,
        band: "result",
        content: ctx.details(words),
        actions: row(<span key="a">{seePieces}</span>, <span key="b">{back()}</span>),
      };
    }

    case "stopped":
      return {
        canvas: avatarFrame,
        band: "looks",
        content: (
          <>
            {eyebrow}
            <h1 className="a-display">Stopped.</h1>
            <p className="mt-4 max-w-[40ch] leading-6">Nothing more was made. Start it again whenever you like.</p>
          </>
        ),
        actions: row(
          <PrimaryButton key="a" onClick={on.start}>
            Start again
          </PrimaryButton>,
          <span key="b">{back()}</span>,
        ),
      };

    case "failed": {
      const copy = errorCopy(state.error.code);
      const from = retryFrom(state);
      const wait = from !== null && from > now ? Math.ceil((from - now) / 1000) : 0;
      const spent = copy.kind === "retry" && from === null;
      const forward: Record<typeof copy.kind, ReactNode> = {
        photo: (
          <LinkButton key="a" to={links.avatar} variant="primary">
            Take a new photo
          </LinkButton>
        ),
        avatar: (
          <LinkButton key="a" to={links.avatar} variant="primary">
            Make my avatar
          </LinkButton>
        ),
        account: (
          <LinkButton key="a" to={links.signIn} variant="primary">
            {state.error.code === "premium_required" ? "See Premium" : "Sign in"}
          </LinkButton>
        ),
        wait: (
          <PrimaryButton key="a" onClick={on.retry} disabled={wait > 0}>
            Try again
          </PrimaryButton>
        ),
        retry:
          from !== null ? (
            <PrimaryButton key="a" onClick={on.retry}>
              Try again
            </PrimaryButton>
          ) : null,
        ours: null,
        look: null,
        today: null,
        stopped: (
          <PrimaryButton key="a" onClick={on.start}>
            Start again
          </PrimaryButton>
        ),
      };
      const lead = forward[copy.kind];
      return {
        canvas: avatarFrame,
        band: "looks",
        content: (
          <>
            {eyebrow}
            <h1 className="a-display">{copy.title}</h1>
            <p role="alert" className="mt-4 max-w-[40ch] leading-6">
              {spent ? "Nothing was made. Try again later, or pick another look." : copy.body}
            </p>
            {copy.kind === "wait" && wait > 0 ? (
              <p className="mt-3 text-[15px] leading-6 text-[var(--muted)]" aria-live="polite">
                You can try again in {wait} {wait === 1 ? "second" : "seconds"}.
              </p>
            ) : null}
          </>
        ),
        actions: row(lead, <span key="b">{back(lead ? "tertiary" : "primary")}</span>, copy.kind === "ours" || copy.kind === "today" ? <span key="c">{seePieces}</span> : null),
      };
    }
  }
}

const device = (): "phone" | "desktop" => (typeof window !== "undefined" && window.matchMedia?.("(min-width: 1024px)").matches ? "desktop" : "phone");

export function AvatarTryOn() {
  const { answers, href, reduced } = useJourney();
  const spec = useStylingSpec();
  const { response, loading } = useStylingResponse(spec);
  const resolved = useMemo(() => resolveFromResponse(response, answers.occasion, answers.hero), [response, answers.occasion, answers.hero]);
  const hero = resolved?.hero ?? null;
  const outfit = response?.outfits.find((o) => o.outfitId === hero?.id) ?? null;
  const selection: PieceSelection = usePieceSelection(hero);
  const [sheet, setSheet] = useState(false);
  const [state, dispatch] = useReducer(tryOnJobReducer, { step: "checking" });
  const [avatarImage, setAvatarImage] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const controller = useRef<AbortController | null>(null);
  const back = href("moment/results");

  useEffect(() => {
    if (response && hero) track("tryon_opened", { recommendationId: response.recommendationId, outfitId: hero.id }, { once: `tryon:${response.recommendationId}:${hero.id}` });
  }, [response, hero]);

  /* His avatar: whether there is one, and its picture for the canvas (an object URL, let go on leaving). */
  useEffect(() => {
    let live = true;
    let url: string | null = null;
    void loadAvatar().then(async (answer) => {
      if (!live) return;
      dispatch({ type: "AVATAR", answer, at: Date.now() });
      if (answer.ok && answer.avatar) {
        url = await avatarPicture();
        if (live) setAvatarImage(url);
        else if (url) URL.revokeObjectURL(url);
      }
    });
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
      controller.current?.abort();
    };
  }, []);

  /* A busy service: the clock ticks while he waits for Try again. */
  const waiting = state.step === "failed" && (retryFrom(state) ?? 0) > now;
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [waiting]);

  const pieces: TryOnPiece[] = useMemo(() => (outfit ? tryOnPieces(outfit) : []), [outfit]);

  const run = useCallback(
    (resumeJob?: string) => {
      if (!hero) return;
      controller.current?.abort();
      const c = new AbortController();
      controller.current = c;
      const requestId = newId("tryon");
      const started = Date.now();
      track("tryon_submitted", { requestId, outfitId: hero.id, adapter: "praxis-engine/jobs", attempt: resumeJob ? 2 : 1 });
      const input = {
        outfitId: hero.id,
        garmentIds: hero.pieces.map((p) => p.id),
        pieces,
        scene: { occasion: answers.occasion ?? undefined, venue: answers.venue ?? undefined, time: answers.time ?? undefined, vibe: answers.vibe ?? undefined },
        device: device(),
      };
      dressAvatar(input, { signal: c.signal, resumeJob, onJob: (job) => !c.signal.aborted && dispatch({ type: "JOB", job }) }).then(
        (dressed) => {
          track("tryon_answered", { requestId, status: dressed.ok ? "ready" : dressed.error.code === "timed_out" ? "timed_out" : "failed", ...(dressed.ok ? {} : { code: dressed.error.code }), durationMs: Date.now() - started });
          if (c.signal.aborted) return;
          setNow(Date.now());
          dispatch({ type: "DONE", dressed, at: Date.now() });
        },
        () => {
          // Stopped: the job is stopped on the server too.
          track("tryon_answered", { requestId, status: "cancelled", durationMs: Date.now() - started });
        },
      );
    },
    [hero, pieces, answers.occasion, answers.venue, answers.time, answers.vibe],
  );

  if (!spec) return <Navigate to={href("")} replace />;
  if (loading) {
    return (
      <Stage spine={momentSpine("looks", answers, href)} back={back} band="looks" canvas={<Frame image={null} alt="" reduced={reduced} />}>
        <p role="status" className="a-display">
          Bringing your look back.
        </p>
      </Stage>
    );
  }
  if (!response || !resolved || !hero) return <Navigate to={back} replace />;

  const on: Handlers = {
    start: () => {
      dispatch({ type: "START", stages: plannedStages(pieces) });
      run();
    },
    stop: () => {
      controller.current?.abort();
      dispatch({ type: "STOPPED" });
    },
    retry: () => {
      if (state.step !== "failed") return;
      dispatch({ type: "RETRY", stages: plannedStages(pieces) });
      // A job that can be carried on goes on from the stage that failed; otherwise a new one starts.
      run(state.error.retryable ? state.jobId : undefined);
    },
    pieces: () => setSheet(true),
  };
  const parts = tryOnJobParts(state, {
    look: hero,
    forThe: forOccasion(answers.occasion),
    reduced,
    avatarImage,
    links: { back, avatar: href("avatar"), signIn: href("moment/results", { gate: "tryon" }) },
    on,
    now,
    chosen: selection.chosen.length,
    details: (words) => <LookDetails look={hero} eyebrow="See it on me" selection={selection} explain={false} personal={<Caption className="mt-3 max-w-[40ch]">{words}</Caption>} />,
  });

  return (
    <Stage spine={momentSpine("looks", answers, href)} back={back} band={parts.band} canvas={parts.canvas} actions={parts.actions}>
      <div data-tryon-step={state.step}>{parts.content}</div>
      <PiecesSheet look={hero} open={sheet} onClose={() => setSheet(false)} selection={selection} />
    </Stage>
  );
}
