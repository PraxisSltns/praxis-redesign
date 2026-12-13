/**
 * Making his avatar (docs/ai-engine.md, "Avatar pipeline"), on a phone or a desktop browser:
 *
 *   1. what an avatar is, and consent to the avatar wording (it names fal, FASHN and Google; the face match runs on Praxis's own servers);
 *   2. a selfie from the camera or an upload (HEIC, PNG and large photos become a JPEG here);
 *   3. the selfie check, on this device: one face, its size, head turn, blur and light, with a retake
 *      hint for each problem worded for a phone or a desktop;
 *   4. his height, weight and build. The weight goes once, in the request that starts the drawing, so the
 *      server can work out his build class; it isn't kept here or anywhere;
 *   5. the drawing job's progress;
 *   6. the drawings: "This is me", or "Try a new photo".
 *
 * The copy calls the result a drawing, or his avatar, never his body. The steps after the photo follow
 * avatarReducer in src/core/avatar.ts.
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { BUILDS, type BuildId } from "../../../shared/body.mjs";
import { approveAvatar, avatarReducer, avatarsOn, canResume, drawAvatar, writeAvatarChoice, type AvatarDetails, type AvatarStep } from "../../../core/avatar";
import { checkSelfie } from "../../../core/adapters/selfieCheck";
import { newId } from "../../../core/ids";
import { consentFor } from "../../../core/images";
import { deviceKind, retakeHint, type SelfieProblem } from "../../../core/selfieCheck";
import { readHeight, readWeight, type HeightUnit, type WeightUnit } from "../../../core/units";
import { useJourney } from "../../lib/journeyContext";
import { useAttachStream } from "../../lib/stream";
import { CandidatePicker } from "../../ui/CandidatePicker";
import { Capture } from "../../ui/Capture";
import { Caption, ChoiceList, LinkButton, PrimaryButton, QuietButton, TextButton } from "../../ui/controls";
import { Frame } from "../../ui/Frame";
import { PhotoConsent } from "../../ui/PhotoConsent";
import { Stage } from "../../ui/Stage";

type Phase = "intro" | "consent" | "photo" | "checking" | "retake";

const COUNT_WORDS: Record<number, string> = { 2: "two", 3: "three", 4: "four" };

const HEIGHT_UNITS = [
  { id: "cm", label: "Centimetres" },
  { id: "ft", label: "Feet and inches" },
] as const;
const WEIGHT_UNITS = [
  { id: "kg", label: "Kilograms" },
  { id: "lb", label: "Pounds" },
] as const;
type BuildPick = BuildId | "auto";
const BUILD_OPTIONS: readonly { id: BuildPick; label: string; hint?: string }[] = [...BUILDS.map((b) => ({ id: b.id, label: b.label })), { id: "auto", label: "Not sure", hint: "Work it out from my weight" }];

/** What went wrong with the drawing, in words he can act on. */
function failureCopy(code: string): { title: string; body: string; newPhoto: boolean; reload?: boolean } {
  switch (code) {
    // The wording he agreed to has changed since this page loaded: only a fresh page has the new one.
    case "consent_missing":
      return { title: "The avatar wording has changed.", body: "Reload the page to read it and agree again. Nothing was sent.", newPhoto: false, reload: true };
    case "person_not_allowed":
      return { title: "I can’t use that photo.", body: "Avatars are for adults only.", newPhoto: true };
    case "person_not_found":
      return { title: "I couldn’t see your face clearly.", body: "Try a selfie facing the camera in even light, with nothing covering your face.", newPhoto: true };
    case "photo_unsuitable":
      return { title: "I can’t draw from that photo.", body: "Try a plain selfie, on your own, with your face uncovered.", newPhoto: true };
    case "body_not_drawn":
    case "photo_retake":
      return { title: "None of the drawings looked enough like you.", body: "Nothing is shown when it doesn’t. A new selfie in good light usually fixes it.", newPhoto: true };
    case "avatar_missing":
      return { title: "Those drawings have expired.", body: "They’re kept for 30 minutes. Take the photo again to make new ones.", newPhoto: true };
    case "body_missing":
      return { title: "I need your height and build.", body: "Check them, then try again.", newPhoto: true };
    case "not_connected":
    case "billable_off":
    case "not_configured":
      return { title: "Avatars aren’t switched on yet.", body: "Nothing was sent and nothing was drawn.", newPhoto: false };
    case "budget_spent":
    case "account_daily_cap":
      return { title: "That’s all the drawings for today.", body: "Nothing was charged. Come back tomorrow to make your avatar.", newPhoto: false };
    case "sign_in_required":
    case "premium_required":
      return { title: "Avatars come with Premium.", body: "Sign in with Premium to make one.", newPhoto: false };
    default:
      return { title: "The drawing didn’t work this time.", body: "Nothing was kept. Try again, or try a new photo.", newPhoto: true };
  }
}

export function Avatar() {
  const { href, reduced } = useJourney();
  const device = useMemo(() => deviceKind(), []);
  const [phase, setPhase] = useState<Phase>("intro");
  const [photo, setPhoto] = useState<string | null>(null);
  const [problem, setProblem] = useState<SelfieProblem | null>(null);
  const [state, dispatch] = useReducer(avatarReducer, { step: "details" } as AvatarStep);
  const [heightUnit, setHeightUnit] = useState<HeightUnit>("cm");
  const [weightUnit, setWeightUnit] = useState<WeightUnit>("kg");
  const [cm, setCm] = useState("");
  const [feet, setFeet] = useState("");
  const [inches, setInches] = useState("");
  const [weight, setWeight] = useState("");
  const [build, setBuild] = useState<BuildPick | null>(null);
  const [errors, setErrors] = useState<{ height?: string; weight?: string; build?: string }>({});
  const controller = useRef<AbortController | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [stream, setStream] = useState<MediaStream | null>(null);
  useAttachStream(videoRef, stream);
  const onStream = useCallback((s: MediaStream | null) => setStream(s), []);
  const back = href("");

  /* Leaving the page stops a drawing on its way. */
  useEffect(() => () => controller.current?.abort(), []);

  const newPhoto = useCallback(() => {
    controller.current?.abort();
    setPhoto(null);
    setProblem(null);
    dispatch({ type: "NEW_PHOTO" });
    setPhase("photo");
  }, []);

  const onCaptured = useCallback(async (image: string) => {
    setPhoto(image);
    setPhase("checking");
    const checked = await checkSelfie(image);
    // When the check can't run in this browser, the server's own photo check still does.
    if (checked.problems.length) {
      setProblem(checked.problems[0]);
      setPhase("retake");
      return;
    }
    setProblem(null);
    dispatch({ type: "NEW_PHOTO" });
    setPhase("photo");
  }, []);

  const run = useCallback((input: Parameters<typeof drawAvatar>[0]) => {
    controller.current?.abort();
    const c = new AbortController();
    controller.current = c;
    const requestId = newId("avatar");
    dispatch({ type: "SUBMIT", requestId });
    drawAvatar(input, { signal: c.signal, onProgress: (text) => dispatch({ type: "PROGRESS", requestId, text }) })
      .then((drawn) => dispatch({ type: "ANSWERED", requestId, drawn }))
      .catch(() => undefined);
  }, []);

  const submit = () => {
    if (!photo) return;
    const h = readHeight(heightUnit === "cm" ? { unit: "cm", cm } : { unit: "ft", feet, inches });
    const w = readWeight({ unit: weightUnit, value: weight });
    const next = { height: h.error ?? undefined, weight: w.error ?? undefined, build: build ? undefined : "Choose your build, or Not sure." };
    setErrors(next);
    if (h.value === null || w.value === null || !build) {
      // The first answer with a problem gets the focus, which also brings it into view on a phone.
      const first = next.height ? (heightUnit === "cm" ? "avatar-cm" : "avatar-ft") : next.weight ? "avatar-weight" : null;
      window.setTimeout(() => (first ? (document.getElementById(first)?.focus(), document.getElementById(first)?.scrollIntoView({ block: "center" })) : document.getElementById("avatar-build-error")?.scrollIntoView({ block: "center" })), 0);
      return;
    }
    const details: AvatarDetails = { heightCm: h.value, weightKg: w.value, build: build === "auto" ? null : build };
    // The weight is sent once, with this request, and not kept: the field is emptied as it goes.
    setWeight("");
    run({ photo, details });
  };

  const note = (text: string) => (
    <p className="a-print-note" aria-hidden="true">
      {text}
    </p>
  );
  const photoFrame = photo ? <Frame image={photo} alt="Your selfie" reduced={reduced} overlay={note("Your selfie, kept on this page only")} /> : <Frame image={null} alt="" reduced={reduced} />;
  const eyebrow = <p className="a-label mb-3 text-[var(--muted)]">Your avatar</p>;
  let canvas: ReactNode = photoFrame;
  let content: ReactNode = null;
  let actions: ReactNode = null;
  let stepName: string = phase;

  const capturing = phase === "photo" && !photo;
  if (phase === "intro") {
    content = (
      <>
        {eyebrow}
        <h1 className="a-display">Make your avatar once.</h1>
        <p className="mt-4 max-w-[40ch] leading-6">From one selfie and your height, weight and build, I draw a few full-length pictures with your face. You pick the one that looks right, and I dress it in the looks you try on.</p>
        {!avatarsOn() ? <Caption className="mt-4 max-w-[40ch]">Avatars aren’t switched on yet. You can go through each step; nothing is sent until they are.</Caption> : null}
      </>
    );
    actions = (
      <div className="flex flex-wrap items-center gap-2">
        <PrimaryButton onClick={() => setPhase(consentFor("avatar") ? "photo" : "consent")}>Continue</PrimaryButton>
        <LinkButton to={back} variant="tertiary">
          Not now
        </LinkButton>
      </div>
    );
  } else if (phase === "consent") {
    content = (
      <>
        {eyebrow}
        <h1 className="a-display">Before you add a selfie.</h1>
        <div className="mt-6">
          <PhotoConsent category="avatar" declineLabel="Not now" onAgree={() => setPhase("photo")} onDecline={() => setPhase("intro")} />
        </div>
      </>
    );
  } else if (capturing) {
    canvas = stream ? <Frame image={null} alt="Camera preview" liveRef={videoRef} live reduced={reduced} /> : photoFrame;
    content = (
      <>
        {eyebrow}
        <h1 className="a-display">Add a selfie.</h1>
        <ul className="mt-4 flex flex-col gap-1 text-[15px] leading-6 text-[var(--muted)]">
          <li>{device === "phone" ? "Hold the phone at arm’s length, facing a window." : "Sit facing a window, with the camera at eye level."}</li>
          <li>Look straight at the camera, head and shoulders in the frame.</li>
          <li>On your own, no glasses if you can, no filter.</li>
        </ul>
        <div className="mt-6">
          <Capture
            category="avatar"
            allowSample={false}
            consented
            cameraTip={device === "phone" ? "Hold the phone at arm’s length, facing a window, then take the photo." : "Sit facing a window, with the camera at eye level, then take the photo."}
            videoRef={videoRef}
            onStream={onStream}
            onCapture={({ image }) => void onCaptured(image)}
          />
        </div>
      </>
    );
    actions = (
      <LinkButton to={back} variant="tertiary">
        Not now
      </LinkButton>
    );
  } else if (phase === "checking") {
    content = (
      <>
        {eyebrow}
        <h1 className="a-display">Checking your selfie.</h1>
        <p role="status" className="mt-4 max-w-[40ch] leading-6 text-[var(--muted)]">
          This happens on your {device === "phone" ? "phone" : "computer"}. Nothing is sent yet.
        </p>
      </>
    );
  } else if (phase === "retake" && problem) {
    const hint = retakeHint(problem, device);
    content = (
      <>
        {eyebrow}
        <h1 className="a-display">{hint.title}</h1>
        <p role="alert" className="mt-4 max-w-[40ch] leading-6">
          {hint.body}
        </p>
      </>
    );
    actions = (
      <div className="flex flex-wrap items-center gap-2">
        <PrimaryButton onClick={newPhoto}>Try a new photo</PrimaryButton>
        <LinkButton to={back} variant="tertiary">
          Not now
        </LinkButton>
      </div>
    );
  } else {
    stepName = state.step;
    switch (state.step) {
      case "details": {
        const field = (id: string, label: string, value: string, set: (v: string) => void, error: string | undefined, errorId: string, inputMode: "numeric" | "decimal", suffix: string) => (
          <label htmlFor={id} className="flex min-w-0 flex-1 flex-col gap-2">
            <span className="text-[13px] leading-5 text-[var(--muted)]">{label}</span>
            <span className="flex items-center gap-2">
              <input id={id} className="a-input" inputMode={inputMode} autoComplete="off" value={value} onChange={(e) => set(e.target.value)} aria-invalid={Boolean(error)} aria-describedby={error ? errorId : undefined} />
              <span aria-hidden="true" className="text-[15px] text-[var(--muted)]">
                {suffix}
              </span>
            </span>
          </label>
        );
        const problemLine = (id: string, text?: string) =>
          text ? (
            <p id={id} role="alert" className="mt-2 text-[15px] leading-snug text-[var(--error)]">
              {text}
            </p>
          ) : null;
        content = (
          <>
            {eyebrow}
            <h1 className="a-display">Now your height and build.</h1>
            <p className="mt-4 max-w-[40ch] leading-6">Your selfie is clear. I’ll draw the rest from these. Your weight is used once, to work out your build, and isn’t kept.</p>
            <h2 className="a-label mt-6 mb-3 text-[var(--muted)]">Height</h2>
            <ChoiceList label="Height in" options={HEIGHT_UNITS} value={heightUnit} onChange={setHeightUnit} columns={2} />
            <div className="mt-3 flex gap-3">
              {heightUnit === "cm" ? (
                field("avatar-cm", "Height", cm, setCm, errors.height, "avatar-height-error", "decimal", "cm")
              ) : (
                <>
                  {field("avatar-ft", "Feet", feet, setFeet, errors.height, "avatar-height-error", "numeric", "ft")}
                  {field("avatar-in", "Inches", inches, setInches, errors.height, "avatar-height-error", "decimal", "in")}
                </>
              )}
            </div>
            {problemLine("avatar-height-error", errors.height)}
            <h2 className="a-label mt-6 mb-3 text-[var(--muted)]">Weight</h2>
            <ChoiceList label="Weight in" options={WEIGHT_UNITS} value={weightUnit} onChange={setWeightUnit} columns={2} />
            <div className="mt-3 flex gap-3">{field("avatar-weight", "Weight", weight, setWeight, errors.weight, "avatar-weight-error", "decimal", weightUnit)}</div>
            {problemLine("avatar-weight-error", errors.weight)}
            <h2 className="a-label mt-6 mb-3 text-[var(--muted)]">Build</h2>
            <ChoiceList label="Your build" options={BUILD_OPTIONS} value={build} onChange={setBuild} columns={2} />
            {problemLine("avatar-build-error", errors.build)}
          </>
        );
        actions = (
          <div className="flex flex-wrap items-center gap-2">
            <PrimaryButton onClick={submit}>Draw my avatar</PrimaryButton>
            <TextButton onClick={newPhoto}>Try a new photo</TextButton>
          </div>
        );
        break;
      }
      case "drawing":
        content = (
          <>
            {eyebrow}
            <h1 className="a-display">Drawing your avatar.</h1>
            <p role="status" className="mt-4 max-w-[40ch] leading-6 text-[var(--muted)]">
              {state.progress ?? "Starting."} This usually takes under a minute.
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
      case "choosing": {
        const shown = state.candidates.find((c) => c.candidate === state.selected) ?? state.candidates[0];
        const index = state.candidates.indexOf(shown);
        canvas = (
          <Frame
            image={shown.image ?? null}
            alt={`Drawing ${index + 1} of ${state.candidates.length}: a full-length picture drawn from your selfie`}
            reduced={reduced}
            overlay={note("Drawn from your selfie")}
            aside={state.candidates.length > 1 ? <CandidatePicker candidates={state.candidates} selected={state.selected} onSelect={(candidate) => dispatch({ type: "SELECT", candidate })} /> : undefined}
          />
        );
        content = (
          <>
            {eyebrow}
            <h1 className="a-display">Which one looks like you?</h1>
            <p className="mt-4 max-w-[40ch] leading-6">
              {state.candidates.length > 1 ? `Here are the best ${COUNT_WORDS[state.candidates.length] ?? state.candidates.length}. ` : ""}Pick the one whose face and proportions look most like you. It’s a drawing, so judge the likeness rather than every detail.
            </p>
            {state.saveError ? (
              <p role="alert" className="mt-4 max-w-[40ch] leading-6">
                {state.saveError.code === "sign_in_required" ? "Sign in to keep your avatar in your account." : "I couldn’t keep it just now. Try This is me again."}
              </p>
            ) : null}
            {state.candidates.length > 1 ? (
              // On a desktop the drawings sit here, under the words; on a phone they stand beside the print.
              <div className="mt-6 hidden lg:block">
                <CandidatePicker candidates={state.candidates} selected={state.selected} onSelect={(candidate) => dispatch({ type: "SELECT", candidate })} vertical={false} />
              </div>
            ) : null}
          </>
        );
        actions = (
          <div className="flex flex-wrap items-center gap-2">
            <PrimaryButton
              onClick={() => {
                const { jobId, selected } = state;
                dispatch({ type: "APPROVE" });
                void approveAvatar(jobId, selected).then((r) => {
                  if (r.ok) writeAvatarChoice({ jobId, candidate: selected, chosenAt: new Date().toISOString() });
                  dispatch(r.ok ? { type: "SAVED", kept: r.kept } : { type: "SAVE_FAILED", error: r.error });
                });
              }}
            >
              This is me
            </PrimaryButton>
            <TextButton onClick={newPhoto}>Try a new photo</TextButton>
          </div>
        );
        break;
      }
      case "saving": {
        const shown = state.candidates.find((c) => c.candidate === state.selected) ?? state.candidates[0];
        canvas = <Frame image={shown.image ?? null} alt="The drawing you picked: a full-length picture drawn from your selfie" reduced={reduced} overlay={note("Drawn from your selfie")} />;
        content = (
          <>
            {eyebrow}
            <h1 className="a-display">Keeping your avatar.</h1>
            <p role="status" className="mt-4 max-w-[40ch] leading-6 text-[var(--muted)]">
              Saving it, encrypted, to your account.
            </p>
          </>
        );
        break;
      }
      case "approved":
        if (state.image) canvas = <Frame image={state.image} alt="Your avatar: a full-length picture drawn from your selfie" reduced={reduced} overlay={note("Your avatar, drawn from your selfie")} />;
        content = (
          <>
            {eyebrow}
            <h1 className="a-display">Your avatar is set.</h1>
            <p className="mt-4 max-w-[40ch] leading-6">
              {state.kept === "account"
                ? "You picked this drawing. It’s kept, encrypted, in your Praxis account until you delete it. Your selfie and the other drawings have been deleted."
                : "You picked this drawing. On this test server it’s kept only until the server restarts. Your selfie and the other drawings have been deleted."}
            </p>
          </>
        );
        actions = (
          <div className="flex flex-wrap items-center gap-2">
            <LinkButton to={back} variant="primary">
              Back to Praxis
            </LinkButton>
            <TextButton onClick={newPhoto}>Try a new photo</TextButton>
          </div>
        );
        break;
      case "failed": {
        const copy = failureCopy(state.error.code);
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
            {canResume(state) && state.jobId ? <PrimaryButton onClick={() => run({ resumeJob: state.jobId as string })}>Try again</PrimaryButton> : null}
            {copy.reload ? <PrimaryButton onClick={() => window.location.reload()}>Reload the page</PrimaryButton> : null}
            {copy.newPhoto ? <TextButton onClick={newPhoto}>Try a new photo</TextButton> : null}
            <LinkButton to={back} variant="tertiary">
              Back to Praxis
            </LinkButton>
          </div>
        );
        break;
      }
    }
  }

  return (
    <Stage back={back} canvas={canvas} actions={actions}>
      <div data-avatar-step={stepName}>{content}</div>
    </Stage>
  );
}
