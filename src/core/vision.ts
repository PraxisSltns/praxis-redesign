/**
 * Image services, behind provider-independent interfaces: colour analysis of a face photo, garment
 * recognition from a wardrobe photo, outfit visualization, and virtual try-on. Each adapter says
 * whether calling it costs money. One switch, read at build time (VITE_ALLOW_BILLABLE_IMAGES), decides
 * whether billable adapters may run at all: when it is off, the registry refuses the call before any
 * request is made, whatever the screens show. Colour reading runs free on the device; the rest are free mocks.
 */
import type { BuildId, StatureId } from "../shared/body.mjs";
import { httpTryOn } from "./adapters/tryonHttp";
import { isOwnPhoto, onDeviceFace, onDeviceGarment } from "./adapters/onDevice";
import { isLive, serviceColourAdapter, serviceGarmentAdapter } from "./ai/bridge";
import { ALLOW_BILLABLE_IMAGES, TRYON_ADAPTER } from "./config";
import type { Slot } from "./contracts";
import { newId } from "./ids";
import { IMAGE_POLICIES, type ImageCategory, type ImageProblem } from "./images";
import { SIM_SLOW_MS, simScenario, wait } from "./sim";

/** A photo the customer gave, as the services see it: a reference, never inlined into analytics. */
export interface ImageInput {
  /** A data URL or object URL held in this tab, or a storage reference once uploads exist. */
  ref: string;
  category: ImageCategory;
  width: number;
  height: number;
  /** The consent the customer gave for this kind of photo. */
  consentVersion: string;
}

export interface Inferred<T> {
  value: T;
  /** Where the estimate came from. "sample" is a fixed example, not an analysis of the photo. */
  source: "sample" | "model";
  adapter: string;
}

export interface ColourAnalysis {
  status: "completed" | "unreadable" | "failed" | "disabled";
  problem?: ImageProblem;
  undertone?: Inferred<"cool" | "warm" | "neutral">;
  contrast?: Inferred<"high" | "medium" | "low">;
}

export interface GarmentAnalysis {
  status: "completed" | "unreadable" | "failed" | "disabled";
  slot?: Inferred<Slot>;
  colour?: Inferred<string>;
  category?: Inferred<string>;
}

/** A generated picture, with what is needed to trace, keep and delete it. */
export interface GeneratedImage {
  imageId: string;
  outfitId: string;
  kind: "styled_visualization" | "try_on";
  sourceGarmentIds: string[];
  provider: string;
  modelVersion: string;
  /** ready: a picture exists. disabled: no engine is connected, so none was made. */
  status: "ready" | "pending" | "failed" | "disabled";
  /** Why it failed, when it did: the provider's code, never the photo. */
  error?: { code: string; message: string; retryable: boolean };
  width?: number;
  height?: number;
  /** Where the image is kept: a URL or a storage key. */
  storageRef?: string;
  /** The engine job that made it, or that failed (so Try again can carry it on from where it stopped). */
  jobId?: string;
  /** True when the body in the picture was drawn, not photographed. */
  bodyDrawn?: boolean;
  createdAt: string;
  retention: { deleteAfter?: string; deletable: boolean };
}

interface Adapter {
  readonly id: string;
  readonly version: string;
  /** True when a call is charged by a provider. Such adapters only run with the switch on. */
  readonly billable: boolean;
}

export interface ColourAnalysisAdapter extends Adapter {
  analyse(image: ImageInput, options?: { signal?: AbortSignal }): Promise<ColourAnalysis>;
}
export interface GarmentRecognitionAdapter extends Adapter {
  recognise(image: ImageInput, options?: { signal?: AbortSignal }): Promise<GarmentAnalysis>;
}
export interface OutfitVisualizationAdapter extends Adapter {
  visualize(outfit: { outfitId: string; garmentIds: string[] }, options?: { signal?: AbortSignal }): Promise<GeneratedImage>;
}
/** How a try-on is run: stopped with `signal`; each stage's progress text goes to `onProgress`. */
export interface TryOnOptions {
  signal?: AbortSignal;
  onProgress?: (text: string) => void;
}
export interface TryOnAdapter extends Adapter {
  tryOn(input: TryOnInput, options?: TryOnOptions): Promise<GeneratedImage>;
}

export interface TryOnInput {
  /** The try-on request this belongs to (src/core/tryon.ts), so the provider's answer can be traced. */
  requestId?: string;
  outfitId: string;
  garmentIds: string[];
  person: ImageInput;
  /** "selfie": only the face is in the photo, and the body is drawn from `body` first. */
  framing?: "full" | "selfie";
  body?: { build: BuildId; stature: StatureId };
  /** The moment the look is for (ids only): the picture is set in that place and light. */
  scene?: TryOnScene;
  /** A failed engine job to carry on from the stage that failed, instead of starting again. */
  resumeJob?: string;
  /** The screen it is shown on: a desktop gets a larger picture. */
  device?: "phone" | "desktop";
  /** "approved": dress the avatar he approved, kept in his account, instead of `person`. */
  avatar?: "approved";
  /** The look's pieces by id and slot (tryOnPieces in tryonReady.ts), so the server finds their cut-outs. */
  pieces?: TryOnPiece[];
}

/** One piece of a look, as the try-on job names it: never a picture or a name. */
export interface TryOnPiece {
  source: "reference" | "retail" | "wardrobe";
  id: string;
  slot: "top" | "bottom" | "shoes" | "extras";
  layer?: "outer" | "base" | null;
}

/** The answers a try-on picture is set in. The server knows the words for each id (server/providers/scene.mjs). */
export interface TryOnScene {
  occasion?: string;
  venue?: string;
  time?: string;
  vibe?: string;
}

/* -------------------------------------------------------------- mocks */

/** The same example every time, labelled as a sample, so nothing pretends the photo was read. */
export const mockColourAnalysis: ColourAnalysisAdapter = {
  id: "mock-colour",
  version: "1.0.0",
  billable: false,
  async analyse(image, options) {
    const sim = simScenario();
    if (sim === "slow") await wait(2500, options?.signal);
    if (sim === "invalid_image") return { status: "unreadable", problem: "too_dark" };
    if (sim === "failure") return { status: "failed" };
    if (image.category !== "face_colour") return { status: "failed" };
    return {
      status: "completed",
      undertone: { value: "cool", source: "sample", adapter: "mock-colour" },
      contrast: { value: "high", source: "sample", adapter: "mock-colour" },
    };
  },
};

export const mockGarmentRecognition: GarmentRecognitionAdapter = {
  id: "mock-garment",
  version: "1.0.0",
  billable: false,
  async recognise() {
    // Nothing is read from the photo: the customer says which piece it is.
    return { status: "completed" };
  },
};

export function notGenerated(outfitId: string, garmentIds: string[], kind: GeneratedImage["kind"], provider: string): GeneratedImage {
  return {
    imageId: newId("img"),
    outfitId,
    kind,
    sourceGarmentIds: garmentIds,
    provider,
    modelVersion: "none",
    status: "disabled",
    createdAt: new Date().toISOString(),
    retention: { deletable: true },
  };
}

/** No pictures are generated: looks use the photographs in the library. */
export const mockVisualization: OutfitVisualizationAdapter = {
  id: "mock-visualization",
  version: "1.0.0",
  billable: false,
  async visualize(outfit) {
    return notGenerated(outfit.outfitId, outfit.garmentIds, "styled_visualization", "mock-visualization");
  },
};

/** How long the stand-in try-on takes to answer: long enough to see the working state, and the same every time. */
export const MOCK_TRY_ON_MS = 1200;

/**
 * The stand-in try-on. It takes the request, checks it, waits a fixed time and answers that no picture
 * was made, because no engine is connected. It never returns a picture: making one that looked like
 * the customer would be a fake. Test mode makes it slow, time out, fail, refuse the photo, or fail
 * once and then work.
 */
export const mockTryOn: TryOnAdapter = {
  id: "mock-try-on",
  version: "1.1.0",
  billable: false,
  async tryOn(input, options) {
    const sim = simScenario();
    if (sim === "timeout") await wait(60_000, options?.signal);
    await wait(sim === "slow" ? SIM_SLOW_MS : MOCK_TRY_ON_MS, options?.signal);
    const base = notGenerated(input.outfitId, input.garmentIds, "try_on", "mock-try-on");
    if (sim === "failure") return { ...base, status: "failed", error: { code: "service_error", message: "The try-on service did not answer.", retryable: true } };
    if (sim === "invalid_image") return { ...base, status: "failed", error: { code: "person_not_found", message: "No person could be found in the photo.", retryable: false } };
    if (!input.person.ref || input.person.category !== "try_on") return { ...base, status: "failed", error: { code: "invalid_request", message: "The request has no try-on photo.", retryable: false } };
    return base;
  },
};

/* ------------------------------------------------- free, on the device */

/**
 * The customer's own photo is read in the browser (src/core/adapters/onDevice.ts). The sample portrait
 * and test mode keep the fixed example, so a sample is never presented as a reading.
 */
export const freeColourAnalysis: ColourAnalysisAdapter = {
  id: "on-device-face",
  version: "1.0.0",
  billable: false,
  async analyse(image, options) {
    if (simScenario() || !isOwnPhoto(image.ref) || image.category !== "face_colour") return mockColourAnalysis.analyse(image, options);
    return onDeviceFace.analyse(image);
  },
};

export const freeGarmentRecognition: GarmentRecognitionAdapter = {
  id: "on-device-colour",
  version: "1.0.0",
  billable: false,
  async recognise(image, options) {
    if (simScenario() || !isOwnPhoto(image.ref)) return mockGarmentRecognition.recognise(image, options);
    return onDeviceGarment.recognise(image);
  },
};

/* ----------------------------------------------------------- registry */

/** The try-on adapter this build uses (VITE_TRYON_ADAPTER): the stand-in unless a real engine is set up. */
export function tryOnAdapterInUse(): TryOnAdapter {
  return TRYON_ADAPTER === "http" ? httpTryOn : mockTryOn;
}

export class BillableCallBlocked extends Error {
  constructor(adapter: string) {
    super(`${adapter} is billable and billable image calls are switched off.`);
    this.name = "BillableCallBlocked";
  }
}

/** Throws before any request when the adapter costs money and the switch is off. */
export function guardBillable(adapter: Adapter, allowed: boolean = ALLOW_BILLABLE_IMAGES): void {
  if (adapter.billable && !allowed) throw new BillableCallBlocked(adapter.id);
}

/**
 * The image services the app uses. Every call goes through guardBillable, so a billable adapter
 * registered here still cannot run unless the deployment allows it.
 */
export function imageServices(
  adapters: {
    colour?: ColourAnalysisAdapter;
    garment?: GarmentRecognitionAdapter;
    visualization?: OutfitVisualizationAdapter;
    tryOn?: TryOnAdapter;
  } = {},
  allowed: boolean = ALLOW_BILLABLE_IMAGES,
) {
  const colour = adapters.colour ?? (isLive("face_colour_analysis") ? serviceColourAdapter() : freeColourAnalysis);
  const garment = adapters.garment ?? (isLive("garment_recognition") ? serviceGarmentAdapter() : freeGarmentRecognition);
  const visualization = adapters.visualization ?? mockVisualization;
  const tryOn = adapters.tryOn ?? tryOnAdapterInUse();
  return {
    async analyseColour(image: ImageInput, options?: { signal?: AbortSignal }): Promise<ColourAnalysis> {
      if (image.consentVersion !== IMAGE_POLICIES.face_colour.consentVersion) return { status: "failed" };
      try {
        guardBillable(colour, allowed);
      } catch {
        return { status: "disabled" };
      }
      return colour.analyse(image, options);
    },
    async recogniseGarment(image: ImageInput, options?: { signal?: AbortSignal }): Promise<GarmentAnalysis> {
      try {
        guardBillable(garment, allowed);
      } catch {
        return { status: "disabled" };
      }
      return garment.recognise(image, options);
    },
    async visualize(outfit: { outfitId: string; garmentIds: string[] }, options?: { signal?: AbortSignal }): Promise<GeneratedImage> {
      try {
        guardBillable(visualization, allowed);
      } catch {
        return notGenerated(outfit.outfitId, outfit.garmentIds, "styled_visualization", visualization.id);
      }
      return visualization.visualize(outfit, options);
    },
    async tryOn(input: TryOnInput, options?: TryOnOptions): Promise<GeneratedImage> {
      if (IMAGE_POLICIES.try_on.status !== "collecting") return notGenerated(input.outfitId, input.garmentIds, "try_on", tryOn.id);
      if (input.person.consentVersion !== IMAGE_POLICIES.try_on.consentVersion) {
        return { ...notGenerated(input.outfitId, input.garmentIds, "try_on", tryOn.id), status: "failed", error: { code: "consent_missing", message: "Consent for this photo is missing or out of date.", retryable: false } };
      }
      try {
        guardBillable(tryOn, allowed);
      } catch {
        return notGenerated(input.outfitId, input.garmentIds, "try_on", tryOn.id);
      }
      return tryOn.tryOn(input, options);
    },
  };
}
