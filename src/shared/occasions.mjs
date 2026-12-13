/**
 * The occasion, venue and time ids, shared by the page (src/shared/catalog.ts, which adds the labels) and
 * the server (server/providers/scene.mjs, which turns them into a scene). One list, so the two can't drift.
 */

export const OCCASION_IDS = ["DINNER", "WORK", "DATE", "WEDDING", "PARTY"];

/** The venues each occasion offers, in the order the page shows them. */
export const VENUE_IDS = {
  DINNER: ["RESTAURANT", "BAR", "HOME", "ROOFTOP"],
  WORK: ["OFFICE", "CLIENT", "EVENT", "REMOTE"],
  DATE: ["RESTAURANT", "BAR", "WALK", "SHOW"],
  WEDDING: ["HOTEL", "GARDEN", "BEACH", "ESTATE"],
  PARTY: ["CLUB", "HOUSE", "ROOFTOP", "LAUNCH"],
};

export const TIME_IDS = ["SUNRISE", "DAY", "SUNSET", "NIGHT"];

/** The times that make sense for each occasion: no sunrise dinner, no sunset at the office. */
export const OCCASION_TIMES = {
  DINNER: ["SUNSET", "NIGHT"],
  WORK: ["DAY", "NIGHT"],
  DATE: ["DAY", "SUNSET", "NIGHT"],
  WEDDING: ["SUNRISE", "DAY", "SUNSET", "NIGHT"],
  PARTY: ["DAY", "SUNSET", "NIGHT"],
};

/** The time a scene takes when he didn't give one. */
export const DEFAULT_TIME = { DINNER: "NIGHT", WORK: "DAY", DATE: "SUNSET", WEDDING: "SUNSET", PARTY: "NIGHT" };

/** The venue a scene takes when he didn't give one. */
export const DEFAULT_VENUE = { DINNER: "RESTAURANT", WORK: "OFFICE", DATE: "RESTAURANT", WEDDING: "GARDEN", PARTY: "HOUSE" };
