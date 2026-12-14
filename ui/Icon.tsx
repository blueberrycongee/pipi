import { Canvas, Path2D, token } from "nsh";
import type { Tokens } from "nsh";

/**
 * pipi's icons: one family, drawn for this app on a 16-point grid with a
 * 1.5-point round stroke, so they sit on whole pixels at their natural size.
 * `stroke` icons are outlines; `fill` icons are solid.
 */
const ICONS = {
  plus: { stroke: "M8 3.5v9M3.5 8h9" },
  minus: { stroke: "M3.5 8h9" },
  shuffle: { stroke: "M2.5 5h2.5l6 6h2.5M11.5 9l2 2-2 2M2.5 11h2.5l1.5-1.5M9.5 6.5L11 5h2.5M11.5 3l2 2-2 2" },
  x: { stroke: "M4.25 4.25l7.5 7.5M11.75 4.25l-7.5 7.5" },
  check: { stroke: "M3.5 8.5l3 3 6-7" },
  chevronDown: { stroke: "M4.25 6.25L8 10l3.75-3.75" },
  chevronUp: { stroke: "M4.25 9.75L8 6l3.75 3.75" },
  chevronLeft: { stroke: "M9.75 4.25L6 8l3.75 3.75" },
  chevronRight: { stroke: "M6.25 4.25L10 8l-3.75 3.75" },
  chevronsUpDown: { stroke: "M5 6.25L8 3.5l3 2.75M5 9.75L8 12.5l3-2.75" },
  arrowUp: { stroke: "M8 12.75V3.5M4 7.25L8 3.25l4 4" },
  arrowLeft: { stroke: "M12.75 8H3.5M7.25 4L3.25 8l4 4" },
  arrowRight: { stroke: "M3.25 8h9.25M8.75 4l4 4-4 4" },
  stop: { fill: "M5.5 4.5h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1z" },
  search: { stroke: "M7.25 11.75a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM10.5 10.5l3 3" },
  folder: { stroke: "M2.5 4.75a1 1 0 0 1 1-1h2.6l1.4 1.5h5a1 1 0 0 1 1 1v5.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z" },
  folderOpen: { stroke: "M4.35 9.75l.95-1.9a1.3 1.3 0 0 1 1.17-.73h6.98a.8.8 0 0 1 .74 1.1l-1.5 3.7a1.2 1.2 0 0 1-1.1.83H3.5a1 1 0 0 1-1-1V4.75a1 1 0 0 1 1-1h2.6l1.4 1.5h4.4a1 1 0 0 1 1 1z" },
  folderPlus: { stroke: "M2.5 4.75a1 1 0 0 1 1-1h2.6l1.4 1.5h5a1 1 0 0 1 1 1v5.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1zM8 7.5v3.5M6.25 9.25h3.5" },
  archive: {
    stroke:
      "M3.25 2.75h9.5a1 1 0 0 1 1 1v1a1 1 0 0 1-1 1h-9.5a1 1 0 0 1-1-1v-1a1 1 0 0 1 1-1zM3.25 5.75v5.5a2 2 0 0 0 2 2h5.5a2 2 0 0 0 2-2v-5.5M6.5 8.5h3",
  },
  unarchive: {
    stroke:
      "M3.25 2.75h9.5a1 1 0 0 1 1 1v1a1 1 0 0 1-1 1h-9.5a1 1 0 0 1-1-1v-1a1 1 0 0 1 1-1zM3.25 5.75v5.5a2 2 0 0 0 2 2h.5M12.75 5.75v5.5a2 2 0 0 1-2 2h-.5M8 13.25V8M6 10l2-2 2 2",
  },
  trash: { stroke: "M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 8.5h6l.5-8.5M6.75 7v3.5M9.25 7v3.5" },
  pencil: { stroke: "M10.25 3.25l2.5 2.5L5.5 13H3v-2.5z" },
  compose: {
    stroke: "M9.5 2.75H4.25A2.25 2.25 0 0 0 2 5v6.75A2.25 2.25 0 0 0 4.25 14H11a2.25 2.25 0 0 0 2.25-2.25V6.5",
    fill: "M6.25 9.75l.6-2.1 5.5-5.5 1.5 1.5-5.5 5.5zM13 1.5l.55-.55a.65.65 0 0 1 .92 0l.58.58a.65.65 0 0 1 0 .92l-.55.55z",
  },
  copy: { stroke: "M6.5 6.5h6.25v6.25H6.5zM3.25 9.5V3.25H9.5" },
  terminal: { stroke: "M2.5 3.5h11v9h-11zM5 6.5l2 1.5-2 1.5M8.75 10h2.25" },
  /** The thinking face: raised left brow, quizzical glance, pensive mouth, and a sculpted hand cradling the chin. */
  thinking: {
    stroke: "M3.05 6.75A5.55 5.55 0 1 1 12.39 10.91",
    detail:
      "M5.25 4.3q1.15-.95 2.25-.15M9.5 5.15q.95-.15 1.9-.34M7.6 9q.9-.04 1.72-.38M4.1 9c.36-.1.7.14.78.52l.3 1.53h3.95c.46 0 .8.34.8.78 0 .44-.34.78-.8.78H7.35c.14.22.18.48.12.78-.12.56-.6.94-1.22.94H4.7c-1.05 0-1.88-.76-1.88-1.82 0-.68.26-1.68.72-2.85.15-.36.31-.58.56-.66z",
    fill: "M6.15 5.64a.72.86 0 1 1 0 1.72a.72.86 0 0 1 0-1.72zM10.05 5.86a.72.86 0 1 1 0 1.72a.72.86 0 0 1 0-1.72z",
  },
  file: { stroke: "M4 2.5h5l3 3v8H4zM9 2.5v3h3" },
  fileText: { stroke: "M4 2.5h5l3 3v8H4zM9 2.5v3h3M6 8.25h4M6 10.75h3" },
  fileEdit: { stroke: "M8.5 2.5H4v11h4M8.5 2.5l3.5 3.5v1.5M9.5 13.5l.4-2 3.1-3.1 1.6 1.6-3.1 3.1z" },
  filePlus: { stroke: "M4 2.5h5l3 3v8H4zM9 2.5v3h3M8 8v3.5M6.25 9.75h3.5" },
  listBullet: { stroke: "M3.25 4.5v.1M3.25 8v.1M3.25 11.5v.1M6.25 4.5h7M6.25 8h7M6.25 11.5h7" },
  listOrdered: { stroke: "M3.5 3.25v3.5M2.75 4l.75-.75M2.75 10.1a1.1 1.1 0 0 1 2 .6c0 .8-2 1.3-2 2.05h2.1M7.25 4.5h6M7.25 8h6M7.25 11.5h6" },
  listTask: { stroke: "M2.5 5l1.25 1.25L6.25 3.75M8.5 5h5M2.75 9.75h3.25v3.25h-3.25zM8.5 11.5h5" },
  quote: { stroke: "M3 4v8M6.5 5.5h6.5M6.5 8h5M6.5 10.5h6" },
  code: { stroke: "M5.5 4.75L2.25 8l3.25 3.25M10.5 4.75L13.75 8l-3.25 3.25M9 3.75l-2 8.5" },
  table: { stroke: "M2.5 3.5h11v9h-11zM2.5 6.75h11M8 6.75v5.75" },
  sliders: { stroke: "M2.5 5h4M10.5 5h3M2.5 11h2M8.5 11h5M10 5a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 0 1 3.5 0zM8 11a1.75 1.75 0 1 1-3.5 0A1.75 1.75 0 0 1 8 11z" },
  gear: {
    stroke:
      "M6.89 4L7.3 2.29A5.75 5.75 0 0 1 8.7 2.29L9.11 4A4.15 4.15 0 0 1 10.04 4.39L11.54 3.47A5.75 5.75 0 0 1 12.53 4.46L11.61 5.96A4.15 4.15 0 0 1 12 6.89L13.71 7.3A5.75 5.75 0 0 1 13.71 8.7L12 9.11A4.15 4.15 0 0 1 11.61 10.04L12.53 11.54A5.75 5.75 0 0 1 11.54 12.53L10.04 11.61A4.15 4.15 0 0 1 9.11 12L8.7 13.71A5.75 5.75 0 0 1 7.3 13.71L6.89 12A4.15 4.15 0 0 1 5.96 11.61L4.46 12.53A5.75 5.75 0 0 1 3.47 11.54L4.39 10.04A4.15 4.15 0 0 1 4 9.11L2.29 8.7A5.75 5.75 0 0 1 2.29 7.3L4 6.89A4.15 4.15 0 0 1 4.39 5.96L3.47 4.46A5.75 5.75 0 0 1 4.46 3.47L5.96 4.39A4.15 4.15 0 0 1 6.89 4zM10.3 8a2.3 2.3 0 1 1-4.6 0a2.3 2.3 0 1 1 4.6 0z",
  },
  github: {
    fill: "M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z",
    pad: 1.75,
  },
  more: { fill: "M3.5 6.9a1.1 1.1 0 1 1 0 2.2 1.1 1.1 0 0 1 0-2.2zM8 6.9a1.1 1.1 0 1 1 0 2.2 1.1 1.1 0 0 1 0-2.2zM12.5 6.9a1.1 1.1 0 1 1 0 2.2 1.1 1.1 0 0 1 0-2.2z" },
  alert: { stroke: "M8 2.75l5.75 10H2.25zM8 6.5v3M8 11.4v.1" },
  info: { stroke: "M8 13.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11zM8 7.5v3.25M8 5.2v.1" },
  refresh: { stroke: "M13 8a5 5 0 1 1-1.6-3.65M13 2.75v2.5h-2.5" },
  sidebar: { stroke: "M2.5 3.5h11v9h-11zM6.25 3.5v9" },
  split: { stroke: "M2.5 3.5h11v9h-11zM8 3.5v9" },
  splitLeft: {
    stroke: "M2.5 3.5h11v9h-11zM8 3.5v9",
    fill: "M2.5 3.5H8v9H2.5z",
  },
  splitRight: {
    stroke: "M2.5 3.5h11v9h-11zM8 3.5v9",
    fill: "M8 3.5h5.5v9H8z",
  },
  swap: { stroke: "M3 5.5h10M10.5 3L13 5.5L10.5 8M13 10.5H3M5.5 8L3 10.5L5.5 13" },
  sparkle: { stroke: "M7 3l1.2 3.3L11.5 7.5 8.2 8.7 7 12 5.8 8.7 2.5 7.5l3.3-1.2zM12.25 2.5v2.5M11 3.75h2.5M12.5 11v2M11.5 12h2" },
  star: {
    stroke: "M8 3.5L9.42 6.49L12.71 6.92L10.3 9.2L10.91 12.45L8 10.87L5.09 12.45L5.7 9.2L3.29 6.92L6.58 6.49Z",
    fill: "M8 3.5L9.42 6.49L12.71 6.92L10.3 9.2L10.91 12.45L8 10.87L5.09 12.45L5.7 9.2L3.29 6.92L6.58 6.49Z",
  },
  pin: { stroke: "M10 2.75L13.25 6M12.25 5L8.75 8.5l.75 2.5-1.25 1.25L3.75 7.75 5 6.5l2.5.75L11 3.75M6 10L2.5 13.5" },
  bolt: { stroke: "M8.75 2L4 9h3.5L7 14l4.75-7H8.25z" },
  chip: { stroke: "M5 5h6v6H5zM7 2.5V5M9 2.5V5M7 11v2.5M9 11v2.5M2.5 7H5M2.5 9H5M11 7h2.5M11 9h2.5" },
  key: { stroke: "M5.75 10.5a2.75 2.75 0 1 1 0-5.5 2.75 2.75 0 0 1 0 5.5zM8.5 7.75h5.25M11.75 7.75V10" },
  external: { stroke: "M6.5 3.5h-3v9h9v-3M9.25 3h3.75v3.75M13 3L7.5 8.5" },
  expand: { stroke: "M9.5 3.5h3v3M12.5 3.5L8.75 7.25M6.5 12.5h-3v-3M3.5 12.5L7.25 8.75" },
  download: { stroke: "M8 2.5v8M4.5 7.25L8 10.75l3.5-3.5M3 13.5h10" },
  fork: { stroke: "M5 5.25v5.5M11 5.25v.5a3 3 0 0 1-3 3H5M6.5 3.75a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0zM6.5 12.25a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0zM12.5 3.75a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z" },
  compact: { stroke: "M3 6.25h10M3 9.75h10M8 1.75v2.5M6.5 3l1.5 1.5L9.5 3M8 14.25v-2.5M6.5 13L8 11.5 9.5 13" },
  image: { stroke: "M2.5 3.5h11v9h-11zM2.5 10.5l3-3 2.5 2.5 2-2 3.5 3.5M10.6 6.1v.1" },
  play: { fill: "M5 3.75a.75.75 0 0 1 1.15-.63l6.5 4.25a.75.75 0 0 1 0 1.26l-6.5 4.25A.75.75 0 0 1 5 12.25z" },
  pause: { fill: "M4.5 3.5h2a.5.5 0 0 1 .5.5v8a.5.5 0 0 1-.5.5h-2a.5.5 0 0 1-.5-.5V4a.5.5 0 0 1 .5-.5zM9.5 3.5h2a.5.5 0 0 1 .5.5v8a.5.5 0 0 1-.5.5h-2a.5.5 0 0 1-.5-.5V4a.5.5 0 0 1 .5-.5z" },
  video: { stroke: "M2 4.25h7.75a1 1 0 0 1 1 1v5.5a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1v-5.5a1 1 0 0 1 1-1zM10.75 6.75l3.5-2v6.5l-3.5-2" },
  audio: { stroke: "M6.5 11.75V4.25l6.5-1.5v7.5M6.5 11.75a1.75 1.75 0 1 1-3.5 0a1.75 1.75 0 0 1 3.5 0zM13 10.25a1.75 1.75 0 1 1-3.5 0a1.75 1.75 0 0 1 3.5 0z" },
  volume: { stroke: "M2.75 6.5h2.25l3-2.5v8l-3-2.5H2.75zM10.75 5.75a3.25 3.25 0 0 1 0 4.5M12.5 4a5.75 5.75 0 0 1 0 8" },
  volumeOff: { stroke: "M2.75 6.5h2.25l3-2.5v8l-3-2.5H2.75zM10.75 6.25l3 3.5M13.75 6.25l-3 3.5" },
  paperclip: { stroke: "M11.25 5.5l-4.5 4.5a1.65 1.65 0 0 1-2.35-2.35l5-5a2.85 2.85 0 0 1 4 4l-5.2 5.2a4.05 4.05 0 0 1-5.7-5.7l4.6-4.6" },
  enter: { stroke: "M12.5 3.5v5.25h-8M7 6.25L4.5 8.75 7 11.25" },
  clock: { stroke: "M8 13.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11zM8 5v3.25l2 1.25" },
  eye: { stroke: "M1.75 8S4 3.75 8 3.75 14.25 8 14.25 8 12 12.25 8 12.25 1.75 8 1.75 8zM9.75 8a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 0 1 3.5 0z" },
  eyeOff: { stroke: "M2.5 2.5l11 11M6.35 4.05A5.8 5.8 0 0 1 8 3.75C12 3.75 14.25 8 14.25 8a10.4 10.4 0 0 1-1.8 2.35M10.35 11.7A5.6 5.6 0 0 1 8 12.25C4 12.25 1.75 8 1.75 8a10.6 10.6 0 0 1 2.05-2.6M9.25 9.25a1.75 1.75 0 0 1-2.5-2.5" },
  plug: { stroke: "M6 2.5v3M10 2.5v3M4.5 5.5h7v2a3.5 3.5 0 0 1-7 0zM8 11v2.5" },
  message: { stroke: "M2.5 3.5h11v7.5H7.25l-3 2.5V11H2.5z" },
  command: { stroke: "M6 6h4v4H6zM6 6V4.5A1.5 1.5 0 1 0 4.5 6zM10 6h1.5A1.5 1.5 0 1 0 10 4.5zM6 10H4.5A1.5 1.5 0 1 0 6 11.5zM10 10v1.5a1.5 1.5 0 1 0 1.5-1.5z" },
  steer: { stroke: "M3.5 3.5v4a2 2 0 0 0 2 2h7M9.75 6.75L12.5 9.5l-2.75 2.75" },
  queue: { stroke: "M3 4.5h10M3 8h6.5M3 11.5h4M10.5 11.5h3M12 10v3" },
  dot: { fill: "M8 5.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5z" },
  globe: { stroke: "M8 13.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11zM2.5 8h11M8 2.5c-3 3.5-3 7.5 0 11M8 2.5c3 3.5 3 7.5 0 11" },
  wrench: { stroke: "M10.5 2.75a3 3 0 0 0-3.4 4.2L2.75 11.3l1.95 1.95 4.35-4.35a3 3 0 0 0 4.2-3.4L11.5 7.25 9 6.5l-.5-2z" },
  agents: { stroke: "M8 2.5a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3zM3.5 10.5a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3zM12.5 10.5a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3zM8 5.5v2.25M8 7.75L4.25 10.5M8 7.75l3.75 2.75" },
  layers: { stroke: "M8 2.5L2.25 5.75 8 9l5.75-3.25zM2.25 9.25L8 12.5l5.75-3.25" },
  shield: { stroke: "M8 2.25l4.75 2v3.5c0 3-2 5.2-4.75 6-2.75-.8-4.75-3-4.75-6v-3.5z" },
  shieldLock: { stroke: "M8 2.25l4.75 2v3.5c0 3-2 5.2-4.75 6-2.75-.8-4.75-3-4.75-6v-3.5zM6.6 8.3V7.15a1.4 1.4 0 0 1 2.8 0V8.3M6.2 8.3h3.6v3.3H6.2z" },
  shieldHalf: { stroke: "M8 2.25l4.75 2v3.5c0 3-2 5.2-4.75 6-2.75-.8-4.75-3-4.75-6v-3.5zM8 2.25v11.5" },
  shieldBolt: { stroke: "M8 2.25l4.75 2v3.5c0 3-2 5.2-4.75 6-2.75-.8-4.75-3-4.75-6v-3.5zM8.7 4.3L5.6 8.6h2.1l-.3 3.2 3.1-4.4H8.4z" },
  phone: { stroke: "M5.25 2.25h5.5a1 1 0 0 1 1 1v9.5a1 1 0 0 1-1 1h-5.5a1 1 0 0 1-1-1v-9.5a1 1 0 0 1 1-1zM7.25 11.5h1.5" },
  mic: { stroke: "M8 1.75a2 2 0 0 1 2 2v4a2 2 0 0 1-4 0v-4a2 2 0 0 1 2-2zM3.75 7.5a4.25 4.25 0 0 0 8.5 0M8 11.75v2.5" },
  laptop: { stroke: "M3.5 3.75h9a.75.75 0 0 1 .75.75v6H2.75v-6a.75.75 0 0 1 .75-.75zM1.5 12.25h13" },
  cloud: { stroke: "M4.75 12.25a2.75 2.75 0 0 1-.4-5.47 3.75 3.75 0 0 1 7.2-.9 3.2 3.2 0 0 1-.3 6.37z" },
  qr: { stroke: "M2.75 2.75h4v4h-4zM9.25 2.75h4v4h-4zM2.75 9.25h4v4h-4zM9.25 9.25v1.5M11.5 9.25h1.75M13.25 11.5v1.75M9.25 13.25h2M11.25 11.3v.1" },
  signOut: { stroke: "M6.5 2.75h-3v10.5h3M10 5.25L12.75 8 10 10.75M12.5 8H6.5" },
  menu: { stroke: "M2.75 4.75h10.5M2.75 8h10.5M2.75 11.25h10.5" },
  wifi: { stroke: "M2.5 6.5a8 8 0 0 1 11 0M4.5 8.75a5 5 0 0 1 7 0M6.6 11a2 2 0 0 1 2.8 0M8 13v.1" },
} as const satisfies Record<
  string,
  ({ stroke: string; detail?: string; fill?: string } | { fill: string }) & { pad?: number }
>;

export type IconName = keyof typeof ICONS;

/** The theme colors an icon takes: a role, never a literal. */
export type Tone = Extract<
  keyof Tokens,
  | "foreground"
  | "background"
  | "muted-foreground"
  | "subtle"
  | "brand"
  | "brand-text"
  | "brand-foreground"
  | "destructive"
  | "success"
  | "warning"
  | "lightbox-ink"
  | "lightbox-ink-muted"
>;

const paths = new Map<string, Path2D>();
const path = (d: string) => {
  let made = paths.get(d);
  if (!made) {
    made = new Path2D(d);
    paths.set(d, made);
  }
  return made;
};

/** An icon of the family, `size` points square (16 by default), in a theme color (`tone`). */
export function Icon(props: { name: IconName; size?: number; tone?: Tone; class?: string }) {
  return (
    <Canvas
      class={props.class}
      style={{ width: props.size ?? 16, height: props.size ?? 16 }}
      accessibilityElementsHidden
      draw={(cx, { width }) => {
        const icon = ICONS[props.name];
        const color = token(props.tone ?? "muted-foreground");
        cx.scale(width / 16, width / 16);
        const pad = "pad" in icon ? Number(icon.pad) : 0;
        if (pad) {
          cx.translate(pad, pad);
          cx.scale((16 - pad * 2) / 16, (16 - pad * 2) / 16);
        }
        if ("stroke" in icon) {
          cx.strokeStyle = color;
          cx.lineWidth = 1.5;
          cx.lineCap = "round";
          cx.lineJoin = "round";
          cx.stroke(path(icon.stroke));
          if ("detail" in icon && icon.detail) {
            cx.lineWidth = 1.15;
            cx.stroke(path(icon.detail));
          }
        }
        if ("fill" in icon && icon.fill) {
          cx.fillStyle = color;
          cx.fill(path(icon.fill));
        }
      }}
    />
  );
}
