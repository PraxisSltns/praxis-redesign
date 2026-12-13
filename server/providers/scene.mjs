/**
 * The scene a try-on is set in, from the occasion, venue and time he chose (src/shared/occasions.mjs, the
 * same ids as the page's catalogue). Plain code: the setting for the occasion, the light for the time of day,
 * the camera, the region's feel and what must never appear. Only these fixed words reach an image model: the
 * browser sends ids, and an id that isn't in the catalogue is refused, so nothing typed goes into a prompt.
 *
 * A setting is the same at every time of day, so it never names the light; the light line does, and indoors
 * it shows the time through the windows and the room's own lamps.
 */
import { DEFAULT_TIME, DEFAULT_VENUE, OCCASION_IDS, OCCASION_TIMES, TIME_IDS, VENUE_IDS } from "../../src/shared/occasions.mjs";

/** What each place looks like for each occasion. A date restaurant has candles; a dinner restaurant doesn't. */
const SETTINGS = {
  DINNER: {
    RESTAURANT: "a refined Lebanese restaurant for a proper dinner: tables laid with white cloths, glassware and simple flowers, stone arches and wooden beams, olive trees in planters, and no candles on the tables",
    BAR: "an elegant cocktail bar in a restored Beirut townhouse: a marble counter, brass details, shelves of unlabelled bottles, velvet stools",
    HOME: "a friend's tasteful Beirut apartment set for dinner: a long table laid for guests, patterned tiled floor, tall arched windows, books and plants",
    ROOFTOP: "a rooftop restaurant terrace in Beirut: low lounge seating, potted olive trees, a glass balustrade, the city's apartment rooftops and the Mediterranean in the distance",
  },
  WORK: {
    OFFICE: "a modern open-plan office: light wood desks, glass-walled meeting rooms, plants, tall windows onto a Mediterranean city of low apartment blocks",
    CLIENT: "a smart client meeting room: a long table with leather chairs, a glass wall, tall windows onto the city",
    EVENT: "the foyer of an industry conference: high tables, a registration desk, a stage seen through open doors, plain banners with no writing",
    REMOTE: "a tidy home study for a video call: a desk with a laptop, a bookshelf, a reading lamp, a framed abstract print, a window with sheer curtains",
  },
  DATE: {
    RESTAURANT: "an intimate restaurant for two: small tables for two, each with candles and a small vase of flowers, soft fabrics, stone walls",
    BAR: "an intimate wine bar: a small zinc counter, low stools, racks of unlabelled bottles, small tables for two",
    WALK: "a quiet street in an old Mediterranean quarter: a café with a few small outdoor tables, stone houses with wooden shutters and balconies, bougainvillea, paving stones",
    SHOW: "a theatre foyer: red velvet curtains, a wide staircase with a brass rail, empty frames where posters would be",
  },
  WEDDING: {
    HOTEL: "a grand hotel ballroom decorated for a wedding: round tables in white linen with tall flower arrangements, chandeliers, a dance floor",
    GARDEN: "a garden decorated for a wedding: an arch of white flowers, rows of white chairs, olive and cypress trees, string lights strung between the trees, a stone path",
    BEACH: "a Mediterranean beach decorated for a wedding: an arch of white flowers and pale fabric on the sand, lanterns along an aisle, the sea and a rocky coastline behind",
    ESTATE: "a Lebanese mountain estate decorated for a wedding: an old stone mansion with arched windows, a terrace with long dressed tables, cypress trees, mountains behind",
  },
  PARTY: {
    CLUB: "a stylish club: a dance floor, a DJ booth, a long bar, velvet booths",
    HOUSE: "a house party in a stylish apartment: a living room with the sofas pushed back, a record player, string lights, drinks on a sideboard",
    ROOFTOP: "a rooftop party on a Beirut terrace: lounge seating, a bar cart, string lights, potted plants, the city's rooftops and the sea behind",
    LAUNCH: "a contemporary art gallery at a launch: white walls with large abstract artworks, a polished concrete floor, a drinks table",
  },
};

/** The places under the sky: the time shows in the sky itself. Everywhere else it shows through windows and lamps. */
const OUTDOOR = new Set(["ROOFTOP", "WALK", "GARDEN", "BEACH", "ESTATE"]);

/** What lights each place once it is dark. */
const SCENE_LIGHTS = {
  RESTAURANT: "pendant lamps over the tables and warm wall lights",
  BAR: "warm lights under the counter and over the shelves",
  HOME: "table lamps and a pendant over the dinner table",
  ROOFTOP: "string lights, lanterns and the city's lights below",
  OFFICE: "desk lamps on, and the city's lights in the windows",
  CLIENT: "ceiling lights, and the city's lights in the windows",
  EVENT: "warm event lighting and spotlights over the stage",
  REMOTE: "a desk lamp and a reading lamp, and the city's lights in the window",
  WALK: "street lamps and the café's warm window light",
  SHOW: "chandeliers and warm wall lights",
  HOTEL: "chandeliers and candles on the tables",
  GARDEN: "string lights between the trees and lanterns along the path",
  BEACH: "moonlight on the sea, and the wedding set behind him lit by lanterns and string lights",
  ESTATE: "the mansion's lit windows, lanterns on the terrace and string lights",
  CLUB: "coloured club lights and the bar's warm lights",
  HOUSE: "string lights and table lamps",
  LAUNCH: "gallery spotlights on the artworks",
};
/** The date restaurant is lit by its candles. */
const SCENE_LIGHTS_FOR = { "DATE-RESTAURANT": "candles on the tables and low pendant lamps" };

/** The light for each time of day, under the sky and indoors. */
const LIGHT = {
  outdoor: {
    SUNRISE: "Sunrise: a low, soft sun from one side, the sky going from cool blue to warm peach at the horizon, long, soft shadows.",
    DAY: "Daytime: bright natural daylight, neutral colour, a clear sky, short shadows.",
    SUNSET: "Early evening: a low golden sun from the side, a warm rim light on him, long shadows, the sky turning from gold to blue.",
    NIGHT: "Night: a dark sky, the only light coming from the scene itself: {lights}. A warm key light on him, deeper shadows.",
  },
  indoor: {
    SUNRISE: "Sunrise: a low, soft sun slanting in through the windows from one side, the light going from cool to warm, long, soft shadows across the floor.",
    DAY: "Daytime: bright natural daylight from the windows, neutral colour, short shadows.",
    SUNSET: "Early evening: a low golden sun through the windows from the side, a warm rim light on him, long shadows, the sky outside turning blue.",
    NIGHT: "Night: dark windows, the only light coming from the room itself: {lights}. A warm key light on him, deeper shadows.",
  },
};

/** What the camera sees: the same for every scene. */
export const CAMERA = "The camera is at eye level, with roughly a 50 mm lens look, and shows the whole man from the top of his head to his shoes, his feet on the ground with a soft contact shadow.";
/** The same, for an empty plate: room left where he will stand. */
export const PLATE_CAMERA = "The camera is at eye level, with roughly a 50 mm lens look, framed for a full-length standing man in the centre foreground: clear ground in the centre where he will stand, the floor visible down to the bottom of the frame.";
/** Where it is. */
export const REGION = "Mediterranean and Lebanese in feel: Beirut-style buildings and rooftops, the Mediterranean coast, Lebanese mountain estates. No recognisable landmarks and no Gulf skylines or glass skyscrapers.";
/** What must never appear, in every prompt. */
export const NEVER = "No text, no signs, no logos and no brand names anywhere, and no watermark.";
export const NO_OTHER_PEOPLE = "No other people anywhere: no guests, staff or passers-by, and no faces in pictures, screens or reflections.";
export const NO_PEOPLE = "No people anywhere: no guests, staff or passers-by, and no faces in pictures, screens or reflections.";

export const TIME_LABELS = { SUNRISE: "Sunrise", DAY: "Day", SUNSET: "Early evening", NIGHT: "Night" };

/** A scene the catalogue doesn't offer. */
export class SceneError extends Error {
  constructor(reason) {
    super(reason);
    this.code = "invalid_scene";
  }
}

const known = (list, id) => typeof id === "string" && list.includes(id);

/**
 * The scene for his answers. A missing time takes the occasion's default (DINNER and PARTY at night, WORK by
 * day, DATE and WEDDING in the early evening), and a missing venue the occasion's own (he may skip that
 * question); a venue or time the occasion doesn't offer, or an id the catalogue doesn't have, throws a
 * SceneError.
 */
export function sceneFor({ occasion, venue: asked, time } = {}) {
  if (!known(OCCASION_IDS, occasion)) throw new SceneError("the occasion isn't one the catalogue offers");
  const venue = asked === undefined || asked === null || asked === "" ? DEFAULT_VENUE[occasion] : asked;
  if (!known(VENUE_IDS[occasion], venue)) throw new SceneError(`the venue isn't one ${occasion} offers`);
  const defaulted = time === undefined || time === null || time === "";
  const t = defaulted ? DEFAULT_TIME[occasion] : time;
  if (!known(TIME_IDS, t) || !OCCASION_TIMES[occasion].includes(t)) throw new SceneError(`that time isn't one ${occasion} offers`);
  const indoor = !OUTDOOR.has(venue);
  const lights = SCENE_LIGHTS_FOR[`${occasion}-${venue}`] ?? SCENE_LIGHTS[venue];
  return {
    key: `${occasion}-${venue}-${t}`,
    occasion,
    venue,
    time: t,
    timeLabel: TIME_LABELS[t],
    defaulted,
    indoor,
    setting: SETTINGS[occasion][venue],
    light: LIGHT[indoor ? "indoor" : "outdoor"][t].replace("{lights}", lights),
    daytime: t === "NIGHT" ? "night" : t === "DAY" ? "day" : t === "SUNRISE" ? "sunrise" : "sunset",
    camera: CAMERA,
    plateCamera: PLATE_CAMERA,
    region: REGION,
    never: NEVER,
  };
}

/** Every scene the catalogue allows: each occasion's venues at each of its times. */
export function allScenes() {
  return OCCASION_IDS.flatMap((o) => VENUE_IDS[o].flatMap((v) => OCCASION_TIMES[o].map((t) => sceneFor({ occasion: o, venue: v, time: t }))));
}

/** Only the known ids, for passing on; null when the scene isn't one the catalogue offers. */
export function cleanScene(scene) {
  if (!scene || typeof scene !== "object") return null;
  try {
    const s = sceneFor(scene);
    return { occasion: s.occasion, venue: s.venue, ...(s.defaulted ? {} : { time: s.time }) };
  } catch {
    return null;
  }
}
