/**
 * His avatar, in his account settings (Your data): the picture, how it was made, and Delete. Reads and deletes
 * through /api/avatar (src/core/tryonJob.ts). Shown only while the AI engine is on.
 */
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { BUILDS, STATURES } from "../../shared/body.mjs";
import { track } from "../../core/analytics";
import { avatarPicture, avatarWords, deleteAvatar, loadAvatar, type AvatarMeta } from "../../core/tryonJob";
import { PrimaryButton, TextButton } from "./controls";

export type YourAvatarState =
  | { step: "loading" }
  | { step: "none" }
  | { step: "has"; avatar: AvatarMeta; confirming: boolean; busy: boolean; failed: boolean }
  | { step: "deleted" }
  | { step: "sign_in" }
  | { step: "unavailable" };

const label = (list: readonly { id: string; label: string }[], id: string) => list.find((x) => x.id === id)?.label ?? null;
const day = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
};

/** What the section shows in each state. Pure, so each state can be drawn in a test. */
export function YourAvatarView({ state, picture, avatarHref, on }: { state: YourAvatarState; picture: string | null; avatarHref: string; on: { ask: () => void; keep: () => void; remove: () => void } }) {
  const heading = (
    <h2 id="your-avatar" className="text-[13px] uppercase tracking-[0.08em] text-[var(--muted)]">
      Your avatar
    </h2>
  );
  let body;
  switch (state.step) {
    case "loading":
      body = (
        <p role="status" className="leading-6 text-[var(--muted)]">
          Finding your avatar.
        </p>
      );
      break;
    case "none":
    case "deleted":
      body = (
        <>
          <p className="max-w-[48ch] leading-6 text-[var(--muted)]">
            {state.step === "deleted" ? "Your avatar is deleted, and nothing of it is kept." : "You haven’t made an avatar. See it on me dresses one, made once from a selfie."}
          </p>
          <Link to={avatarHref} className="a-control a-tertiary -ml-2 self-start">
            Make my avatar
          </Link>
        </>
      );
      break;
    case "sign_in":
      body = <p className="max-w-[48ch] leading-6 text-[var(--muted)]">Your avatar is kept in your account. Sign in to see it or delete it.</p>;
      break;
    case "unavailable":
      body = <p className="max-w-[48ch] leading-6 text-[var(--muted)]">I can’t reach your avatar right now. Try again later.</p>;
      break;
    case "has": {
      const { avatar } = state;
      const build = label(BUILDS, avatar.build);
      const stature = label(STATURES, avatar.stature);
      const made = day(avatar.approvedAt);
      body = (
        <>
          <div className="flex items-start gap-4">
            <div className="a-frame w-[96px] flex-none">{picture ? <img src={picture} alt="Your avatar" className="h-full w-full object-cover" /> : null}</div>
            <div className="flex flex-col gap-1">
              <p className="leading-6">{avatarWords(avatar)}</p>
              {avatar.source !== "photo" && (build || stature) ? <p className="text-[13px] leading-5 text-[var(--muted)]">{[build && `Build: ${build}`, stature && `Height: ${stature}`].filter(Boolean).join(". ")}.</p> : null}
              {made ? <p className="text-[13px] leading-5 text-[var(--muted)]">Kept in your account, encrypted, since {made}.</p> : null}
            </div>
          </div>
          {state.confirming ? (
            <div className="flex flex-col gap-3">
              <p className="max-w-[46ch] leading-6">This deletes your avatar from your account. See it on me will ask you to make a new one. It can’t be undone.</p>
              <div className="flex flex-wrap items-center gap-2">
                <PrimaryButton onClick={on.remove} disabled={state.busy}>
                  {state.busy ? "Deleting…" : "Delete my avatar"}
                </PrimaryButton>
                <TextButton onClick={on.keep} disabled={state.busy}>
                  Keep it
                </TextButton>
              </div>
            </div>
          ) : (
            <TextButton className="-ml-2 self-start" onClick={on.ask}>
              Delete my avatar
            </TextButton>
          )}
          {state.failed ? (
            <p role="alert" className="text-[15px] text-[var(--error)]">
              I couldn’t delete it just now. Try again.
            </p>
          ) : null}
        </>
      );
      break;
    }
  }
  return (
    <section aria-labelledby="your-avatar" className="flex flex-col gap-3">
      {heading}
      {body}
    </section>
  );
}

export function YourAvatar({ avatarHref }: { avatarHref: string }) {
  const [state, setState] = useState<YourAvatarState>({ step: "loading" });
  const [picture, setPicture] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    let url: string | null = null;
    void loadAvatar().then(async (answer) => {
      if (!live) return;
      if (!answer.ok) return setState({ step: answer.error.code === "sign_in_required" ? "sign_in" : "unavailable" });
      if (!answer.avatar) return setState({ step: "none" });
      setState({ step: "has", avatar: answer.avatar, confirming: false, busy: false, failed: false });
      url = await avatarPicture();
      if (live) setPicture(url);
      else if (url) URL.revokeObjectURL(url);
    });
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, []);

  const set = (patch: Partial<Extract<YourAvatarState, { step: "has" }>>) => setState((s) => (s.step === "has" ? { ...s, ...patch } : s));
  const remove = async () => {
    set({ busy: true, failed: false });
    const r = await deleteAvatar();
    if (!r.ok) return set({ busy: false, failed: true });
    track("photo_deleted", { category: "avatar" });
    if (picture) URL.revokeObjectURL(picture);
    setPicture(null);
    setState({ step: "deleted" });
  };
  return <YourAvatarView state={state} picture={picture} avatarHref={avatarHref} on={{ ask: () => set({ confirming: true }), keep: () => set({ confirming: false }), remove: () => void remove() }} />;
}
