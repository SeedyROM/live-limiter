export interface Settings {
  /** 0.3 = light, 0.6 = movie, 1 = wall of sound */
  intensity: number;
  dialogDb: number;
  outputDb: number;
  /** Limiter true-peak ceiling, dBTP (-3..-0.1). Nothing leaves the chain above this. */
  ceilingDb: number;
  /** A/B: pass audio through untouched (still captured, same latency path). Per tab, never saved. */
  bypass: boolean;
}

/** What gets remembered per site: everything except the A/B switch. */
export type Profile = Omit<Settings, 'bypass'>;

/**
 * "Quiet hours" in the UI. Between fromHour and toHour (local time, wraps midnight) each site uses
 * its own quieter, flatter profile. Called `night` internally (and in storage).
 */
export interface NightSchedule {
  enabled: boolean;
  fromHour: number;
  toHour: number;
}

export const DEFAULT_NIGHT: NightSchedule = { enabled: false, fromHour: 22, toHour: 7 };

/** Popup <- background: everything the popup needs to draw for one tab. */
export interface TabStatus {
  active: boolean;
  settings: Settings;
  /** hostname the settings belong to ('' for pages without one, e.g. file:// or chrome://) */
  site: string;
  night: NightSchedule;
  /** the night profile is the one in use right now */
  nightNow: boolean;
  /** current keyboard shortcut for toggling, '' if unset or taken by another extension */
  shortcut: string;
}

export const DEFAULT_SETTINGS: Settings = {
  intensity: 0.6,
  dialogDb: 2,
  outputDb: 0,
  ceilingDb: -1,
  bypass: false,
};

export interface Meters {
  levelerDb: number;
  /** compressor gain reduction per band (dB, <= 0): < 120 Hz, 120 Hz-1 kHz, 1-5 kHz, > 5 kHz */
  lowGr: number;
  lowMidGr: number;
  highMidGr: number;
  highGr: number;
  limiterGr: number;
  inputLufs: number;
  /** short-term (3 s) loudness of what leaves the chain, LUFS (measured in bypass too) */
  outputLufs: number;
  /** Sample peak of the captured input / processed output over the last meter window, dBFS. */
  inPeakDb: number;
  outPeakDb: number;
  /** Filled in by the offscreen doc: 'running' means the AudioContext is actually playing. */
  ctxState?: AudioContextState;
  /** set if the DSP crashed; audio is then passing through unprocessed */
  dspError?: string;
  /**
   * Firefox/Safari only, sent instead of meters: why this page's audio isn't being processed
   * (DRM, a cross-origin source, a blocking page policy). Shown as is.
   */
  notice?: string;
}

/** Popup -> background */
export type BgMessage =
  | { target: 'background'; type: 'status'; tabId: number; site?: string }
  | { target: 'background'; type: 'start'; tabId: number; site?: string }
  | { target: 'background'; type: 'stop'; tabId: number }
  | { target: 'background'; type: 'settings'; tabId: number; site?: string; settings: Settings }
  | { target: 'background'; type: 'night'; night: NightSchedule }
  /** forget a site's remembered profiles; no site = forget all */
  | { target: 'background'; type: 'forget'; site?: string }
  | { target: 'background'; type: 'meters'; tabId: number }
  /** Firefox/Safari content script, when media first plays in a frame: is this tab on? (tab from the sender) */
  | { target: 'background'; type: 'hello' }
  /**
   * Firefox/Safari content script, alongside its answer to 'meters': the same answer, sent
   * directly. Safari can settle tabs.sendMessage with another frame's empty answer (an ad iframe),
   * so the background keeps this copy for the next poll. (Tab from the sender.)
   */
  | { target: 'background'; type: 'meters-push'; reply: Partial<Meters> };

/** Background -> content script engine (Firefox/Safari), sent to every frame of the tab */
export type InpageMessage =
  | { target: 'inpage'; type: 'start'; settings: Settings }
  | { target: 'inpage'; type: 'stop' }
  | { target: 'inpage'; type: 'settings'; settings: Settings }
  | { target: 'inpage'; type: 'meters' };

/** Background -> content script reply to 'hello' */
export interface HelloReply {
  active: boolean;
  settings?: Settings;
}

/** Background -> offscreen */
export type OffscreenMessage =
  | { target: 'offscreen'; type: 'start'; tabId: number; streamId: string; settings: Settings }
  | { target: 'offscreen'; type: 'stop'; tabId: number }
  | { target: 'offscreen'; type: 'settings'; tabId: number; settings: Settings }
  | { target: 'offscreen'; type: 'meters'; tabId: number };

/** Offscreen -> background (capture ended on its own, e.g. tab navigated) */
export type OffscreenEvent = { target: 'background'; type: 'ended'; tabId: number };

/** Parameter ids shared with dsp/core/src/chain.rs `Param`. */
export const PARAM = { bypass: 0, intensity: 1, outputDb: 2, ceilingDb: 3, dialogDb: 4 } as const;

/**
 * Settings -> the worklet's [id, value] pairs. Settings can come from an older background/popup
 * (e.g. the extension was rebuilt but not reloaded) and miss newer fields; fill them from defaults
 * rather than sending undefined.
 */
export function toParams(partial: Partial<Settings>): [number, number][] {
  const s = { ...DEFAULT_SETTINGS, ...partial };
  return [
    [PARAM.intensity, s.intensity],
    [PARAM.dialogDb, s.dialogDb],
    [PARAM.outputDb, s.outputDb],
    [PARAM.ceilingDb, s.ceilingDb],
    [PARAM.bypass, s.bypass ? 1 : 0],
  ];
}
