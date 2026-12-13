/**
 * The contracts between the Praxis interface and whatever recommends the looks: today a deterministic
 * mock adapter, later a production service (Gemini or another provider). Screens only read these
 * shapes, so replacing the adapter changes no screen. Plain TypeScript with no framework; the
 * validators that guard the boundary live in validate.ts.
 *
 * Three kinds of garment data stay distinct on purpose: a retailer product (something that can be
 * bought), a wardrobe item (something the customer already owns), and a visualization (a picture of
 * a look, which proves nothing about stock, exact colour or fit).
 */

/** Bumped when a field changes meaning or a required field is added. */
export const CONTRACT_VERSION = "1.0";

export type Occasion = "DINNER" | "WORK" | "DATE" | "WEDDING" | "PARTY";
export type TimeOfDay = "SUNRISE" | "DAY" | "SUNSET" | "NIGHT";
/** The feel the customer asked for: Classic, Sharp or Relaxed on screen. */
export type Vibe = "SAFE" | "SHARP" | "RELAXED";
export type BudgetBand = "SENSIBLE" | "ELEVATED" | "OPEN";
export type Slot = "top" | "bottom" | "shoes" | "extras";
export type Currency = "USD";

/* ------------------------------------------------------------------ request */

/** A piece the customer owns, as the recommendation service sees it. Never carries the photo. */
export interface WardrobeItemRef {
  wardrobeItemId: string;
  slot: Slot;
  /** What the customer called it, or the sample's name. */
  label: string;
  /** sample: an example piece. upload: the customer's own, with a photo. described: their own, by name only. */
  source: "sample" | "upload" | "described";
  /** The colour, in the customer's words, when they gave one. */
  colour?: string;
}

/** What feedback so far says, for an engine that can use it. The mock adapter does not. */
export interface PreferenceSnapshot {
  likedOutfitIds: string[];
  rejectedOutfitIds: string[];
  reasonCounts: Partial<Record<FeedbackReason, number>>;
  dislikedGarmentIds: string[];
}

/** The Style DNA as an engine may use it. Each value says whether the customer confirmed it. */
export interface StyleProfileSummary {
  undertone?: { value: "cool" | "warm" | "neutral"; basis: AttributeBasis };
  contrast?: { value: "high" | "medium" | "low"; basis: AttributeBasis };
  fit?: { value: "SLIM" | "REGULAR" | "RELAXED"; basis: AttributeBasis };
  week?: { value: "OFFICE" | "SOCIAL" | "CASUAL" | "MIXED"; basis: AttributeBasis };
  tastes: string[];
}

/** Estimated by an analysis, confirmed by the customer, or corrected by them. */
export type AttributeBasis = "inferred" | "confirmed" | "corrected";

export interface StylingRequest {
  requestId: string;
  /** The same answers always give the same key, so a response can be tied to the exact inputs it answered. */
  inputKey: string;
  contractVersion: string;
  journey: "style_a_moment";
  anonymousSessionId: string;
  userId?: string;
  occasion: Occasion;
  venue: {
    /** The answer's id, such as RESTAURANT. */
    type: string;
    /** The answer as the customer read it, such as "Restaurant". */
    label: string;
    context?: string;
  };
  timeOfDay: TimeOfDay;
  preferredVibe: Vibe;
  budget: {
    band: BudgetBand;
    minimum?: number;
    maximum?: number;
    currency: Currency;
  };
  /** The saved Style DNA, when there is one: its id and version, such as dna_ab12_v3. */
  styleProfileId?: string;
  /** What the Style DNA currently says, corrections winning over estimates. Never a photo or a measurement. */
  styleProfile?: StyleProfileSummary;
  wardrobeItems: WardrobeItemRef[];
  preferences?: PreferenceSnapshot;
  location?: { country?: string; city?: string };
  generatedAt: string;
}

/* ----------------------------------------------------------------- response */

export type PriceStatus = "example" | "estimated" | "live";
export type Availability = "in_stock" | "out_of_stock" | "unknown";

/**
 * How a piece can be bought. Praxis does not assume it takes every payment: a piece may be bought on
 * the retailer's own site, through an affiliate link, through a retailer integration, or one day in a
 * Praxis checkout. "none" means it cannot be bought from here yet, and the screens say so.
 */
export type PurchaseRoute =
  | { kind: "retailer_site" | "affiliate"; url: string }
  | { kind: "retailer_integration" | "native"; integrationId: string }
  | { kind: "none"; reason: "example_product" | "not_supported" };

/** A reference to something a retailer sells (the RetailProduct of the integration brief). */
export interface ProductRef {
  productId: string;
  retailerId: string;
  retailerName: string;
  /** Such as "Knitwear" or "Shoes", as the retailer files it. */
  category?: string;
  price: number;
  currency: Currency;
  /** Example prices are illustrations; only live prices come from a retailer feed. */
  priceStatus: PriceStatus;
  /** Stock as the retailer reported it. "unknown" unless a feed says otherwise. */
  availability: Availability;
  /** Sizes the retailer lists, when it lists them. */
  availableSizes?: string[];
  /** Per size, when the feed reports it; a size missing here has unknown stock. */
  sizeAvailability?: Record<string, Availability>;
  productUrl?: string;
  imageUrl?: string;
  /** When the price and stock were last read from the retailer. */
  lastUpdatedAt?: string;
  purchase?: PurchaseRoute;
  /** Only when the retailer supplies it, such as "2 to 4 days". */
  deliveryEstimate?: string;
  /** Checked and cut out for See it on me (server/engine/garments.mjs). Missing or false: not offered for try-on. */
  tryOnReady?: boolean;
}

export type RetailProduct = ProductRef;

/** Within the top: the outer layer (blazer, jacket, overshirt) worn over the base (shirt, knit, t-shirt). */
export type Layer = "outer" | "base";

/** What a piece is, in the shared ontology's words (src/shared/ontology.mjs), so its picture can be checked against it. */
export interface GarmentAttributes {
  subcategory?: string;
  colour?: string;
  material?: string;
  fit?: string;
  silhouette?: string;
  formality?: number;
}

interface GarmentBase {
  garmentId: string;
  slot: Slot;
  name: string;
  /** Tops only, when the look layers them. */
  layer?: Layer;
  attributes?: GarmentAttributes;
}

export interface RetailGarment extends GarmentBase {
  source: "retail";
  product: ProductRef;
  /** The store's variant the picture and the sizes refer to, when the feed names one. */
  retailerVariantId?: string;
}

export interface WardrobeGarment extends GarmentBase {
  source: "wardrobe";
  wardrobeItemId: string;
}

/**
 * A piece from the Praxis reference catalogue (src/core/catalogue/reference.ts): it completes the
 * styling when no store piece is right, and is never priced or bought from here.
 */
export interface ReferenceGarment extends GarmentBase {
  source: "reference";
  referenceId: string;
  /** What it is, so the customer can find something like it: such as "Chelsea boots, black leather". */
  description?: string;
  /** A picture of the reference piece (a crop of a Praxis library photograph). */
  image?: ReferenceImage;
}

/** A library photograph and the part of it that shows the piece, as fractions of its width and height. */
export interface ReferenceImage {
  src: string;
  region: { x: number; y: number; w: number; h: number };
}

export type Garment = RetailGarment | WardrobeGarment | ReferenceGarment;

export type VisualizationKind = "product_photo" | "styled_visualization" | "try_on";

/** A picture of the look. It shows a styling, and is never proof of stock, exact colour or fit. */
export interface Visualization {
  imageId: string;
  outfitId: string;
  kind: VisualizationKind;
  url: string;
  /** Who made it: "praxis-library" for the curated photographs. */
  provider: string;
  /**
   * "exact" only when the picture has been checked to show these very garments (verified); otherwise
   * "representative": a styling visualization, where product details may differ (illustrative).
   */
  fidelity: "exact" | "representative";
  sourceGarmentIds: string[];
  /** mock: a stand-in picture from the mock visualization provider, not made for these pieces. */
  status: "ready" | "pending" | "processing" | "mock" | "failed" | "unavailable";
  /** The composition the picture was made or chosen for (src/core/catalogue/visualize.ts), so it is never reused for other pieces. */
  cacheKey?: string;
  width?: number;
  height?: number;
  createdAt?: string;
  /** What the picture's checks found (generated pictures only), such as "shoes visible". */
  checks?: VisualizationCheck[];
}

/** One check of a generated picture against its pieces. */
export interface VisualizationCheck {
  check: string;
  ok: boolean;
  note?: string;
}

export type FactorKind = "occasion" | "venue" | "time" | "style" | "budget" | "body" | "colour" | "wardrobe" | "weather" | "style_dna" | "feedback";

export interface RecommendationFactor {
  factor: FactorKind;
  /** The input as the customer gave it, such as "Restaurant". */
  value: string;
  /** What it did to this look, in a few plain words. */
  influence?: string;
}

export interface RecommendationExplanation {
  /** One sentence tying the look to the brief. */
  summary: string;
  contributingFactors: RecommendationFactor[];
  /** Where the words came from: fixed rules in the mock adapter, or a model's validated decision data. */
  source: "mock_rules" | "model";
}

export type OutfitRole = "classic" | "sharper" | "relaxed";

export interface OutfitRecommendation {
  outfitId: string;
  /** 1 is the pick. */
  rank: number;
  role: OutfitRole;
  title: string;
  /** Why the pieces work together. */
  rationale: string;
  explanation: RecommendationExplanation;
  garments: Garment[];
  visualization: Visualization;
  pricing: {
    /** Retail pieces only; owned pieces cost nothing. */
    total: number;
    currency: Currency;
    status: PriceStatus;
  };
}

export type ResponseStatus = "completed" | "partial" | "empty" | "failed";

export interface StylingResponse {
  recommendationId: string;
  requestId: string;
  inputKey: string;
  contractVersion: string;
  adapter: { id: string; version: string };
  /** Demonstration: looks from a fixed sample set. Personalized: built for this customer by a real engine. */
  mode: "demonstration" | "personalized";
  status: ResponseStatus;
  outfits: OutfitRecommendation[];
  /** Why fewer looks than usual came back, or what stood in. */
  fallback?: { code: string; message: string };
  error?: { code: string; message: string; retryable: boolean };
  createdAt: string;
}

/* ----------------------------------------------------------------- feedback */

export type FeedbackKind = "more_like_this" | "not_for_me";
export type FeedbackReason = "too_formal" | "too_casual" | "wrong_colours" | "wrong_fit" | "too_expensive";

export interface OutfitFeedback {
  eventId: string;
  anonymousSessionId: string;
  userId?: string;
  recommendationId: string;
  requestId: string;
  outfitId: string;
  garmentId?: string;
  feedback: FeedbackKind;
  reason?: FeedbackReason;
  adapter: { id: string; version: string };
  createdAt: string;
}
