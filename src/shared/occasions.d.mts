export type OccasionKey = "DINNER" | "WORK" | "DATE" | "WEDDING" | "PARTY";
export type TimeKey = "SUNRISE" | "DAY" | "SUNSET" | "NIGHT";
export declare const OCCASION_IDS: readonly OccasionKey[];
export declare const VENUE_IDS: Readonly<Record<OccasionKey, readonly string[]>>;
export declare const TIME_IDS: readonly TimeKey[];
export declare const OCCASION_TIMES: Readonly<Record<OccasionKey, readonly TimeKey[]>>;
export declare const DEFAULT_TIME: Readonly<Record<OccasionKey, TimeKey>>;
export declare const DEFAULT_VENUE: Readonly<Record<OccasionKey, string>>;
