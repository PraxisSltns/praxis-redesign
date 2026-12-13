/**
 * See it on me. For the look chosen on the results (the URL's hero), one page walks through every
 * step: what try-on is, what happens to the photo and consent, the camera or an upload, the checks,
 * a preview to keep or retake, confirming, the request and its working state, and the answer, with
 * Try again, another photo, or back to the looks.
 *
 * The steps follow the state machine in src/core/tryon.ts and the request goes through the image
 * services, so connecting a real engine changes the adapter only. While no engine is connected the
 * answer says so plainly: no picture is ever made to look like the customer.
 *
 * Two kinds of photo: full length (from the knees up), dressed as it is; or a selfie, whose body the
 * server draws first from his face and the build and height he picks here, then dresses. The answer
 * says which, so a drawn body is never passed off as his own.
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { Navigate } from "react-router-dom";
import { BUILDS, STATURES, type BuildId, type StatureId } from "../../../shared/body.mjs";
import { track } from "../../../core/analytics";
import { BUYING_OPEN, TRYON_ADAPTER } from "../../../core/config";
import { AvatarTryOn } from "./AvatarTryOn";
import { anonymousId } from "../../../core/identity";
import { writeJson, session } from "../../../core/ids";
import { consentFor, IMAGE_POLICIES } from "../../../core/images";
import { buildTryOnRequest, canRetry, readTryOnPhoto, runTryOn, startStep, TRYON_SLOW_AFTER_MS, tryOnReducer, writeTryOnPhoto, type TryOnOutcome, type TryOnPhoto } from "../../../core/tryon";
import { tryOnAdapterInUse } from "../../../core/vision";
import { imageStats } from "../../lib/image";
import { useJourney } from "../../lib/journeyContext";
import { forOccasion, resolveFromResponse } from "../../lib/looks";
import { usePieceSelection } from "../../lib/selection";
import { momentSpine } from "../../lib/spine";
import { useAttachStream } from "../../lib/stream";
import { useStylingResponse, useStylingSpec } from "../../lib/styling";
import { Capture } from "../../ui/Capture";
import { Caption, ChoiceList, LinkButton, PrimaryButton, QuietButton, TextButton } from "../../ui/controls";
import { Frame } from "../../ui/Frame";
import { PhotoConsent } from "../../ui/PhotoConsent";
import { PiecesSheet } from "../../ui/PiecesSheet";
import { Stage } from "../../ui/Stage";

/** The last try-on request in this tab, without the photo, so it can be traced. */
const REQUEST_KEY = "praxis_tryon_request";

type Framing = "full" | "selfie";

const TIPS: Record<Framing, string[]> = {
  full: ["Stand against a plain wall", "From the knees up, arms relaxed", "Good, even light, no filter"],
  selfie: ["Face the camera, head and shoulders", "Good, even light, no filter", "I’ll draw the rest of you from your build and height"],
};
const CAMERA_TIP: Record<Framing, string> = {
  full: "Stand back so I can see you from the knees up, then take the photo.",
  selfie: "Hold the phone at eye level, look straight at it, then take the photo.",
};
const FRAMINGS: readonly { id: Framing; label: string; hint: string }[] = [
  { id: "full", label: "A full-length photo", hint: "Truest fit" },
  { id: "selfie", label: "A selfie", hint: "Just your face" },
];

/** What went wrong, in words the customer can act on. */
function failureCopy(outcome: TryOnOutcome, framing: Framing): { title: string; body: string } {
  if (outcome.status === "timed_out") return { title: "The try-on took too long.", body: "Nothing was made. Try again, or come back to it later." };
  switch (outcome.error?.code) {
    case "person_not_found":
      return framing === "selfie"
        ? { title: "I couldn’t see your face clearly.", body: "Try a selfie facing the camera in even light, with nothing covering your face." }
        : { title: "I couldn’t find you in that photo.", body: "Try one where you’re standing, facing the camera, from the knees up." };
    case "person_not_allowed":
      return { title: "I can’t use that photo.", body: "Try-on is for adults only." };
    case "body_not_drawn":
      return { title: "I couldn’t draw you well enough.", body: "Nothing was shown, because it didn’t look enough like you. Try again, or use a full-length photo." };
    case "garments_unavailable":
      return { title: "This look can’t be tried on yet.", body: "Try-on needs a look with a top and trousers I have pictures of. Go back and pick another look." };
    case "body_missing":
      return { title: "I need your build and height.", body: "Pick them under your selfie, then try again." };
    case "consent_missing":
      return { title: "I need your agreement first.", body: "Read how the photo is used and agree, then try again." };
    case "photo_too_small":
      return { title: "That photo is too small.", body: "Try a larger one, or take one with the camera." };
    default:
      return { title: "The try-on didn’t work this time.", body: "Nothing was made and your photo is still here. Try again, or use another photo." };
  }
}

/**
 * With the AI engine on, See it on me dresses his approved avatar (AvatarTryOn). Without it, the photo walk-
 * through below explains each step and says plainly that no picture is made.
 */
export function TryOn() {
  return TRYON_ADAPTER === "http" ? <AvatarTryOn /> : <PhotoTryOn />;
}

function PhotoTryOn() {
  const { answers, href, go, reduced, user } = useJourney();
  const spec = useStylingSpec();
  const { response, loading } = useStylingResponse(spec);
  const resolved = useMemo(() => resolveFromResponse(response, answers.occasion, answers.hero), [response, answers.occasion, answers.hero]);
  const hero = resolved?.hero ?? null;
  const selection = usePieceSelection(hero);
  const [sheet, setSheet] = useState(false);
  const [state, dispatch] = useReducer(tryOnReducer, null, () => startStep(readTryOnPhoto()));
  const [checking, setChecking] = useState(false);
  const [framing, setFraming] = useState<Framing>("full");
  const [build, setBuild] = useState<BuildId | null>(null);
  const [stature, setStature] = useState<StatureId | null>(null);
  const controller = useRef<AbortController | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [stream, setStream] = useState<MediaStream | null>(null);
  useAttachStream(videoRef, stream);
  const onStream = useCallback((s: MediaStream | null) => setStream(s), []);
  const back = href("moment/results");

  /* Opening try-on for a look is counted once per look and set. */
  useEffect(() => {
    if (response && hero) track("tryon_opened", { recommendationId: response.recommendationId, outfitId: hero.id }, { once: `tryon:${response.recommendationId}:${hero.id}` });
  }, [response, hero]);

  /* Leaving the page stops a request on its way. */
  useEffect(() => () => controller.current?.abort(), []);

  /**
   * Sends the confirmed photo with this look, as a new request with its own id. Try again passes the job
   * that failed, so the engine carries it on from the stage that failed.
   */
  const send = useCallback(
    (photo: TryOnPhoto, attempt: number, retry: boolean, resumeJob?: string) => {
      if (!hero || !response) return;
      const adapter = tryOnAdapterInUse();
      const request = buildTryOnRequest({
        anonymousSessionId: anonymousId(),
        userId: user?.id,
        recommendationId: response.recommendationId,
        stylingRequestId: response.requestId,
        outfitId: hero.id,
        garmentIds: hero.pieces.map((p) => p.id),
        photo,
        scene: { occasion: answers.occasion ?? undefined, venue: answers.venue ?? undefined, time: answers.time ?? undefined, vibe: answers.vibe ?? undefined },
        adapter: { id: adapter.id, version: adapter.version },
      });
      controller.current?.abort();
      const c = new AbortController();
      controller.current = c;
      dispatch(retry ? { type: "RETRY", requestId: request.requestId } : { type: "CONFIRM", requestId: request.requestId });
      dispatch({ type: "STARTED" });
      writeJson(session(), REQUEST_KEY, { request, outcome: null });
      track("tryon_submitted", { requestId: request.requestId, outfitId: hero.id, adapter: `${adapter.id}/${adapter.version}`, attempt });
      const slow = setTimeout(() => dispatch({ type: "SLOW" }), TRYON_SLOW_AFTER_MS);
      const onProgress = (text: string) => {
        if (!c.signal.aborted) dispatch({ type: "PROGRESS", requestId: request.requestId, text });
      };
      void runTryOn(request, photo, { signal: c.signal, onProgress, resumeJob }).then((outcome) => {
        clearTimeout(slow);
        // The stored record keeps the answer, never the photo or the picture.
        writeJson(session(), REQUEST_KEY, { request, outcome: { ...outcome, image: outcome.image ? { ...outcome.image, storageRef: undefined } : undefined } });
        track("tryon_answered", { requestId: request.requestId, status: outcome.status, code: outcome.error?.code, durationMs: outcome.durationMs });
        if (!c.signal.aborted || outcome.status === "cancelled") dispatch({ type: "ANSWERED", outcome });
      });
    },
    [hero, response, user?.id, answers.occasion, answers.venue, answers.time, answers.vibe],
  );

  const retake = useCallback(() => {
    controller.current?.abort();
    writeTryOnPhoto(null);
    track("photo_deleted", { category: "try_on" });
    dispatch({ type: "RETAKE" });
  }, []);

  const onCaptured = useCallback(async (image: string, via: "camera" | "upload") => {
    setChecking(true);
    const stats = await imageStats(image);
    setChecking(false);
    const photo: TryOnPhoto = { image, source: via, framing, width: stats.width, height: stats.height, consentVersion: IMAGE_POLICIES.try_on.consentVersion, takenAt: new Date().toISOString() };
    writeTryOnPhoto(photo);
    track("tryon_photo_ready", { source: via, framing });
    dispatch({ type: "PHOTO", photo });
  }, [framing]);

  /* A selfie kept from before brings its build and height back. */
  const keptBody = state.step === "preview" ? state.photo.body : undefined;
  useEffect(() => {
    if (keptBody) {
      setBuild(keptBody.build);
      setStature(keptBody.stature);
    }
  }, [keptBody]);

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

  const forThe = forOccasion(answers.occasion);
  const note = (text: string) => (
    <p className="a-print-note" aria-hidden="true">
      {text}
    </p>
  );
  const lookOnModel = <Frame image={hero.image} alt={`${hero.title} ${forThe}, on a model`} reduced={reduced} overlay={note("The look you chose, on a model")} />;
  const photoFrame = (photo: TryOnPhoto, caption: string) => <Frame image={photo.image} alt="Your photo" reduced={reduced} overlay={note(caption)} />;

  let canvas = lookOnModel;
  let actions: ReactNode = null;
  let content: ReactNode = null;
  const eyebrow = <p className="a-label mb-3 text-[var(--muted)]">See it on me</p>;

  switch (state.step) {
    case "explain":
      content = (
        <>
          {eyebrow}
          <h1 className="a-display">See this look on you.</h1>
          <p className="mt-4 max-w-[40ch] leading-6">Give me one photo of you, full length or a selfie, and I’ll show the {hero.title} look on you, so you can judge the fit and the colours before you buy.</p>
          <Caption className="mt-4 max-w-[40ch]">Try-on isn’t switched on yet. I’ll take you through each step and tell you plainly what happens; no picture is made to look like you.</Caption>
        </>
      );
      actions = (
        <div className="flex flex-wrap items-center gap-2">
          <PrimaryButton
            onClick={() => {
              dispatch({ type: "CONTINUE" });
              if (consentFor("try_on")) dispatch({ type: "CONSENTED" });
            }}
          >
            Continue
          </PrimaryButton>
          <LinkButton to={back} variant="tertiary">
            Back to your looks
          </LinkButton>
        </div>
      );
      break;

    case "consent":
      content = (
        <>
          {eyebrow}
          <h1 className="a-display">Before you add a photo.</h1>
          <div className="mt-6">
            <PhotoConsent category="try_on" declineLabel="Not now" onAgree={() => dispatch({ type: "CONSENTED" })} onDecline={() => go("moment/results")} />
          </div>
        </>
      );
      break;

    case "capture":
      canvas = stream ? <Frame image={null} alt="Camera preview" liveRef={videoRef} live reduced={reduced} /> : lookOnModel;
      content = (
        <>
          {eyebrow}
          <h1 className="a-display">Add a photo of you.</h1>
          <div className="mt-6">
            <ChoiceList label="Which photo" options={FRAMINGS} value={framing} onChange={setFraming} />
          </div>
          <ul className="mt-4 flex flex-col gap-1 text-[15px] leading-6 text-[var(--muted)]">
            {TIPS[framing].map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ul>
          <div className="mt-6">
            <Capture
              category="try_on"
              allowSample={false}
              consented
              cameraTip={CAMERA_TIP[framing]}
              videoRef={videoRef}
              onStream={onStream}
              onCapture={({ image, via }) => void onCaptured(image, via ?? "upload")}
            />
          </div>
          {checking ? (
            <p role="status" className="mt-4 text-[15px] leading-6 text-[var(--muted)]">
              Checking your photo.
            </p>
          ) : null}
        </>
      );
      actions = (
        <LinkButton to={back} variant="tertiary">
          Back to your looks
        </LinkButton>
      );
      break;

    case "preview": {
      const selfie = state.photo.framing === "selfie";
      const ready = !selfie || (build !== null && stature !== null);
      const use = () => {
        if (!selfie || !build || !stature) return send(state.photo, 1, false);
        // The build and height go with the photo, so Try again sends them too.
        const photo: TryOnPhoto = { ...state.photo, body: { build, stature } };
        writeTryOnPhoto(photo);
        dispatch({ type: "PHOTO", photo });
        send(photo, 1, false);
      };
      canvas = photoFrame(state.photo, selfie ? "Your selfie, kept in this tab only" : "Your photo, kept in this tab only");
      content = selfie ? (
        <>
          {eyebrow}
          <h1 className="a-display">Now your build.</h1>
          <p className="mt-4 max-w-[40ch] leading-6">Your selfie is clear enough. I’ll draw you full length from it, so tell me your build and height, then I’ll put the {hero.title} look on you.</p>
          <h2 className="a-label mt-6 mb-3 text-[var(--muted)]">Your build</h2>
          <ChoiceList label="Your build" options={BUILDS} value={build} onChange={setBuild} columns={2} />
          <h2 className="a-label mt-6 mb-3 text-[var(--muted)]">Your height</h2>
          <ChoiceList label="Your height" options={STATURES} value={stature} onChange={setStature} columns={2} />
        </>
      ) : (
        <>
          {eyebrow}
          <h1 className="a-display">Is this photo right?</h1>
          <p className="mt-4 max-w-[40ch] leading-6">It’s large and bright enough. Use it to try on the {hero.title} look, or take another.</p>
        </>
      );
      actions = (
        <div className="flex flex-wrap items-center gap-2">
          <PrimaryButton onClick={use} disabled={!ready}>
            {selfie ? "Use this selfie" : "Use this photo"}
          </PrimaryButton>
          <TextButton onClick={retake}>Retake</TextButton>
          <LinkButton to={back} variant="tertiary">
            Back to your looks
          </LinkButton>
        </div>
      );
      break;
    }

    case "submitted":
    case "processing":
      canvas = photoFrame(state.photo, "Your photo, with the look you chose");
      content = (
        <>
          {eyebrow}
          <h1 className="a-display">Sending your try-on.</h1>
          <p role="status" className="mt-4 max-w-[40ch] leading-6 text-[var(--muted)]">
            {state.step === "processing" && state.progress ? state.progress : "Working on it."}
            {state.step === "processing" && state.slow
              ? state.photo.framing === "selfie"
                ? " A full-length picture is drawn from your selfie first, so this can take a few minutes. You can wait, or stop and come back to it."
                : " This can take a couple of minutes. You can wait, or stop and come back to it."
              : null}
          </p>
        </>
      );
      actions = (
        <QuietButton
          onClick={() => {
            controller.current?.abort();
            dispatch({ type: "CANCEL" });
          }}
        >
          Stop
        </QuietButton>
      );
      break;

    case "cancelled":
      canvas = photoFrame(state.photo, "Your photo, kept in this tab only");
      content = (
        <>
          {eyebrow}
          <h1 className="a-display">Stopped.</h1>
          <p className="mt-4 max-w-[40ch] leading-6">Nothing was made. Your photo is still here if you want to send it again.</p>
        </>
      );
      actions = (
        <div className="flex flex-wrap items-center gap-2">
          <PrimaryButton onClick={() => send(state.photo, 1, false)}>Send again</PrimaryButton>
          <TextButton onClick={retake}>Use another photo</TextButton>
          <LinkButton to={back} variant="tertiary">
            Back to your looks
          </LinkButton>
        </div>
      );
      break;

    case "result": {
      const { outcome } = state;
      const lookActions = (
        <>
          <TextButton onClick={() => setSheet(true)} disabled={selection.chosen.length === 0}>
            {BUYING_OPEN ? "Check out" : "See the pieces"}
          </TextButton>
          <LinkButton to={back} variant="tertiary">
            Back to your looks
          </LinkButton>
        </>
      );
      if (outcome.status === "ready" && outcome.image?.storageRef) {
        const drawn = state.photo.framing === "selfie";
        canvas = (
          <Frame
            image={outcome.image.storageRef}
            alt={drawn ? `${hero.title}, shown on you, drawn from your selfie` : `${hero.title}, shown on your photo`}
            reduced={reduced}
            overlay={note(drawn ? "Your face from your selfie. Your body is drawn" : "Made by try-on from your photo")}
          />
        );
        content = (
          <>
            {eyebrow}
            <h1 className="a-display">Here it is on you.</h1>
            <p className="mt-4 max-w-[40ch] leading-6">
              {drawn
                ? `This is the ${hero.title} look on you. Your face is from your selfie; your body is drawn from the build and height you gave, so judge the colours and how the pieces go together more than the fit.`
                : `This is the ${hero.title} look on your photo. Judge the colours and the proportions; the fit of each piece comes from its size.`}
            </p>
          </>
        );
        actions = (
          <div className="flex flex-wrap items-center gap-2">
            <QuietButton onClick={retake}>Use another photo</QuietButton>
            {lookActions}
          </div>
        );
      } else if (outcome.status === "not_connected" && (outcome.image?.error?.code === "budget_spent" || outcome.image?.error?.code === "account_daily_cap")) {
        // Switched on, but today's try-ons are used up: say so, rather than that it isn't switched on.
        canvas = photoFrame(state.photo, "Your photo. No picture was made from it");
        content = (
          <>
            {eyebrow}
            <h1 className="a-display">That’s all the try-ons for today.</h1>
            <p className="mt-4 max-w-[40ch] leading-6">Nothing was made and nothing was charged. Your photo stays in this tab, so you can try the {hero.title} look again tomorrow.</p>
          </>
        );
        actions = (
          <div className="flex flex-wrap items-center gap-2">
            <LinkButton to={back} variant="primary">
              Back to your looks
            </LinkButton>
            <TextButton onClick={() => setSheet(true)} disabled={selection.chosen.length === 0}>
              {BUYING_OPEN ? "Check out" : "See the pieces"}
            </TextButton>
          </div>
        );
      } else if (outcome.status === "not_connected") {
        canvas = photoFrame(state.photo, "Your photo. No picture was made from it");
        content = (
          <>
            {eyebrow}
            <h1 className="a-display">Try-on isn’t switched on yet.</h1>
            <p className="mt-4 max-w-[40ch] leading-6">I sent the {hero.title} look with your photo, and the try-on service answered that it can’t make pictures yet. Nothing was made to look like you.</p>
          </>
        );
        actions = (
          <div className="flex flex-wrap items-center gap-2">
            <LinkButton to={back} variant="primary">
              Back to your looks
            </LinkButton>
            <TextButton onClick={retake}>Use another photo</TextButton>
            <TextButton onClick={() => setSheet(true)} disabled={selection.chosen.length === 0}>
              {BUYING_OPEN ? "Check out" : "See the pieces"}
            </TextButton>
          </div>
        );
      } else {
        const copy = failureCopy(outcome, state.photo.framing ?? "full");
        canvas = photoFrame(state.photo, "Your photo, kept in this tab only");
        content = (
          <>
            {eyebrow}
            <h1 className="a-display">{copy.title}</h1>
            <p role="alert" className="mt-4 max-w-[40ch] leading-6">
              {copy.body}
            </p>
          </>
        );
        actions = (
          <div className="flex flex-wrap items-center gap-2">
            {canRetry(state) ? <PrimaryButton onClick={() => send(state.photo, state.attempt + 1, true, outcome.error?.retryable ? outcome.image?.jobId : undefined)}>Try again</PrimaryButton> : null}
            <TextButton onClick={retake}>Use another photo</TextButton>
            {lookActions}
          </div>
        );
      }
      break;
    }
  }

  return (
    <Stage spine={momentSpine("looks", answers, href)} back={back} band="looks" canvas={canvas} actions={actions}>
      <div data-tryon-step={state.step}>{content}</div>
      <PiecesSheet look={hero} open={sheet} onClose={() => setSheet(false)} selection={selection} />
    </Stage>
  );
}
