/**
 * Each state of See it on me with the AI engine (screens/moment/AvatarTryOn.tsx) and of the avatar in Your
 * data (ui/YourAvatar.tsx), drawn to markup: what he reads, and which ways forward each state offers.
 */
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { tryOnJobParts, type Handlers } from "../../screens/moment/AvatarTryOn";
import { YourAvatarView, type YourAvatarState } from "../YourAvatar";
import { ERROR_COPY, WAIT_MS, type AvatarMeta, type TryOnJobState } from "../../../core/tryonJob";
import type { Look } from "../../../shared/catalog";

const look = { id: "date_sharper_01", title: "Sharper", image: "/images/date_sharper_01.jpg", why: "", pieces: [], total: 0 } as unknown as Look;
const avatar: AvatarMeta = { avatarId: "av_1", build: "athletic", stature: "medium", source: "drawn", approvedAt: "2026-12-11T10:00:00.000Z" };
const none = () => {};
const on: Handlers = { start: none, stop: none, retry: none, pieces: none };
const links = { back: "/moment/results", avatar: "/avatar", signIn: "/moment/results?gate=tryon" };

function draw(state: TryOnJobState, now = 1000) {
  const parts = tryOnJobParts(state, { look, forThe: "for a date", reduced: true, avatarImage: "blob:avatar", links, on, now, chosen: 2, details: (caption) => <p data-details="">The look’s details. {caption}</p> });
  const html = (node: ReactNode) => renderToStaticMarkup(<MemoryRouter>{node}</MemoryRouter>);
  return { ...parts, content: html(parts.content), actions: html(parts.actions), canvas: html(parts.canvas) };
}
/** The labels of the buttons and links in the action row, and which are disabled. */
const buttons = (html: string) => [...html.matchAll(/<(button|a)\b([^>]*)>(.*?)<\/\1>/g)].map((m) => `${m[3]}${/disabled/.test(m[2]) ? " (disabled)" : ""}`);
const failed = (code: string, over: Partial<Extract<TryOnJobState, { step: "failed" }>> = {}): TryOnJobState => ({ step: "failed", avatar, error: { code, message: "", retryable: true }, retried: false, at: 1000, ...over });
const running = (stages: { name: string; status: string }[]): TryOnJobState => ({ step: "running", avatar, retried: false, stages: stages.map((s) => ({ ...s, attempts: 1 })) });

describe("See it on me, state by state", () => {
  it("checking: says it is finding his avatar", () => {
    const d = draw({ step: "checking" });
    expect(d.content).toMatch(/role="status"[^>]*>Finding your avatar\./);
    expect(buttons(d.actions)).toEqual([]);
  });

  it("no avatar: asks him to make one, and goes to the avatar page", () => {
    const d = draw({ step: "no_avatar" });
    expect(d.content).toMatch(/Make your avatar first\./);
    expect(d.actions).toMatch(/href="\/avatar"[^>]*>Make my avatar/);
    expect(buttons(d.actions)).toEqual(["Make my avatar", "Back to your looks"]);
  });

  it("ready: shows his avatar and offers to dress it, saying how it was made", () => {
    const d = draw({ step: "ready", avatar });
    expect(d.canvas).toMatch(/src="blob:avatar"/);
    expect(d.content).toMatch(/The face is based on your selfie\. The body is drawn from the build and height you chose\./);
    expect(buttons(d.actions)).toEqual(["Dress my avatar", "Back to your looks"]);
  });

  it("running: lists the stages, done, now and to come, with Stop and no percentages", () => {
    const d = draw(running([
      { name: "trousers", status: "done" },
      { name: "inner", status: "done" },
      { name: "top", status: "running" },
      { name: "shoes", status: "waiting" },
      { name: "venue", status: "waiting" },
      { name: "check", status: "waiting" },
    ]));
    const items = [...d.content.matchAll(/<li[^>]*>.*?<\/li>/g)].map((m) => m[0]);
    expect(items.map((li) => /data-state="(\w+)"/.exec(li)![1])).toEqual(["done", "done", "now", "next", "next", "next"]);
    expect(items[2]).toMatch(/aria-current="step"/);
    expect(items[2]).toMatch(/The jacket/);
    expect(d.content).toMatch(/role="status"[^>]*>The jacket, in progress\./);
    expect(d.content).not.toMatch(/\d+\s?%/);
    expect(buttons(d.actions)).toEqual(["Stop"]);
  });

  it("result: the picture runs full width on a phone and sits beside the look's details on desktop", () => {
    const d = draw({ step: "result", avatar, image: "data:image/jpeg;base64,AA", jobId: "j1" });
    expect(d.band).toBe("result");
    // Edge to edge in its half on desktop; full width at 3:4 on a phone (the result band, a-layout.css).
    expect(d.canvas).toMatch(/data-bleed="always"/);
    expect(d.canvas).toMatch(/src="data:image\/jpeg;base64,AA"/);
    expect(d.canvas).toMatch(/alt="Your avatar in the Sharper look for a date"/);
    expect(d.content).toMatch(/data-details=""/);
    expect(d.content).toMatch(/The body is drawn from the build and height you chose/);
    // No caption over the picture, where it could cover his face.
    expect(d.canvas).not.toMatch(/a-print-note/);
    expect(buttons(d.actions)).toEqual(["See the pieces", "Back to your looks"]);
  });

  it("stopped: nothing more was made, and he can start again", () => {
    const d = draw({ step: "stopped", avatar, retried: false });
    expect(d.content).toMatch(/Nothing more was made/);
    expect(buttons(d.actions)).toEqual(["Start again", "Back to your looks"]);
  });

  it("failed, his photo: asks for a new photo and says why", () => {
    const d = draw(failed("photo_retake", { error: { code: "photo_retake", message: "", retryable: false } }));
    expect(d.content).toMatch(/I need a new photo of you\./);
    expect(d.content).toMatch(/too dark, blurred or cut off/);
    expect(d.actions).toMatch(/href="\/avatar"[^>]*>Take a new photo/);
    expect(buttons(d.actions)).not.toContain("Try again");
  });

  it("failed, our side: try-on isn't available right now, and no Try again", () => {
    for (const code of ["billing_required", "not_configured", "model_unavailable"]) {
      const d = draw(failed(code));
      expect(d.content).toMatch(/Try-on isn’t available right now\./);
      expect(buttons(d.actions)).toEqual(["Back to your looks", "See the pieces"]);
    }
  });

  it("failed, busy: Try again waits a minute, counting down, then opens", () => {
    const waiting = draw(failed("rate_limited"), 1000 + 15_000);
    expect(waiting.content).toMatch(/Try again in a minute\./);
    expect(waiting.content).toMatch(/You can try again in 45 seconds\./);
    expect(buttons(waiting.actions)).toEqual(["Try again (disabled)", "Back to your looks"]);
    const open = draw(failed("rate_limited"), 1000 + WAIT_MS);
    expect(open.content).not.toMatch(/You can try again in/);
    expect(buttons(open.actions)).toEqual(["Try again", "Back to your looks"]);
  });

  it("failed, a timeout or a provider's error: one Try again, then none", () => {
    for (const code of ["timed_out", "provider_error"]) {
      expect(buttons(draw(failed(code)).actions)).toEqual(["Try again", "Back to your looks"]);
      const spent = draw(failed(code, { retried: true }));
      expect(buttons(spent.actions)).toEqual(["Back to your looks"]);
      expect(spent.content).toMatch(/Try again later, or pick another look\./);
    }
  });

  it("failed, the look, today's limit, the account and no avatar: only the way forward each allows", () => {
    expect(buttons(draw(failed("garments_unavailable")).actions)).toEqual(["Back to your looks"]);
    expect(buttons(draw(failed("budget_spent")).actions)).toEqual(["Back to your looks", "See the pieces"]);
    expect(buttons(draw(failed("sign_in_required")).actions)).toEqual(["Sign in", "Back to your looks"]);
    expect(buttons(draw(failed("premium_required")).actions)).toEqual(["See Premium", "Back to your looks"]);
    expect(buttons(draw(failed("avatar_missing")).actions)).toEqual(["Make my avatar", "Back to your looks"]);
  });

  it("draws every code's state with its own words, and none calls a drawn body his own", () => {
    for (const code of Object.keys(ERROR_COPY)) {
      const d = draw(failed(code));
      expect(d.content, code).toContain(ERROR_COPY[code].title);
      expect(`${d.content}${d.actions}`, code).not.toMatch(/\byour (own )?body\b/i);
    }
  });
});

describe("Your avatar, in Your data", () => {
  const draw = (state: YourAvatarState, picture: string | null = "blob:avatar") => renderToStaticMarkup(<MemoryRouter><YourAvatarView state={state} picture={picture} avatarHref="/avatar" on={{ ask: none, keep: none, remove: none }} /></MemoryRouter>);
  const has = (over: Partial<Extract<YourAvatarState, { step: "has" }>> = {}): YourAvatarState => ({ step: "has", avatar, confirming: false, busy: false, failed: false, ...over });

  it("shows his avatar, how it was made, and Delete", () => {
    const html = draw(has());
    expect(html).toMatch(/<img src="blob:avatar" alt="Your avatar"/);
    expect(html).toMatch(/The face is based on your selfie/);
    expect(html).toMatch(/Build: Athletic\. Height: 170 to 180 cm\./);
    expect(html).toMatch(/since 11 December 2026/);
    expect(buttons(html)).toEqual(["Delete my avatar"]);
  });

  it("asks before deleting, and says so while it deletes", () => {
    expect(buttons(draw(has({ confirming: true })))).toEqual(["Delete my avatar", "Keep it"]);
    expect(buttons(draw(has({ confirming: true, busy: true })))).toEqual(["Deleting… (disabled)", "Keep it (disabled)"]);
    expect(draw(has({ failed: true }))).toMatch(/role="alert"[^>]*>I couldn’t delete it just now/);
  });

  it("says a full-length photo avatar is from his photo, with no build drawn", () => {
    const html = draw(has({ avatar: { ...avatar, source: "photo" } }));
    expect(html).toMatch(/Your avatar is from your full-length photo\./);
    expect(html).not.toMatch(/Build:/);
  });

  it("has words for no avatar, a deleted one, signed out, and the server out of reach", () => {
    expect(draw({ step: "loading" })).toMatch(/Finding your avatar/);
    expect(draw({ step: "none" })).toMatch(/You haven’t made an avatar/);
    expect(buttons(draw({ step: "none" }))).toEqual(["Make my avatar"]);
    expect(draw({ step: "deleted" })).toMatch(/Your avatar is deleted, and nothing of it is kept\./);
    expect(draw({ step: "sign_in" })).toMatch(/Sign in to see it or delete it\./);
    expect(draw({ step: "unavailable" })).toMatch(/can’t reach your avatar right now/);
  });
});
