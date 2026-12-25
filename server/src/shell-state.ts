// P1-4 state canonicalization. The shell's last screen / ticker /
// indicator / market symbol / terminal tab / report used to live only
// in localStorage (fm-workspace), while the workspace layout and
// terminal presets/holdings lived on the server — refresh, back
// button and deep links disagreed with each other. Decision: the
// server is the canonical store for all user state; localStorage is
// only an instant-paint cache carrying the server version it was
// written from. The URL hash (client/src/routing.ts) is the
// navigation record: a hash present at load wins over both, and the
// resulting route is then saved here as the new canonical state.
//
// Shell state is last-navigation-wins (it is a pointer, not user
// data), so saves always succeed and the version is a monotonic
// ordering counter the client cache validates against. User-data
// whole-replace saves (terminal presets/holdings, workspace layout)
// instead reject on a stale baseVersion — see terminal.ts/roadmap.ts.
import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { eq } from "drizzle-orm";
import * as schema from "./schema";
import { isNonOwnerViewer } from "./viewer";

export const SHELL_SCREENS = [
  "home", "markets", "indicators", "regimes", "connect", "politics",
  "companies", "reports", "institute", "calendar", "terminal",
  "roadmap", "freedata", "forecast", "archive", "alerts", "sources",
] as const;
export const SHELL_TERMINAL_TABS = [
  "screener", "overlay", "portfolio", "yield", "derivatives",
  "practitioner", "marketPractitioner",
] as const;

const STATE_KEY = "shell_state_v1";

const shellStateSchema = z.object({
  screen: z.enum(SHELL_SCREENS),
  ticker: z.string().trim().min(1).max(12),
  indicatorId: z.string().trim().min(1).max(80).nullable(),
  marketSymbol: z.string().trim().min(1).max(12),
  terminalTab: z.enum(SHELL_TERMINAL_TABS),
  reportId: z.enum(["daily", "macro", "risk"]),
});
type ShellState = z.infer<typeof shellStateSchema>;

const storedSchema = shellStateSchema.extend({
  version: z.number().int().min(0),
  updatedAt: z.string(),
});

const DEFAULT_STATE: ShellState = {
  screen: "home",
  ticker: "NVDA",
  indicatorId: null,
  marketSymbol: "SPY",
  terminalTab: "screener",
  reportId: "daily",
};

/** Stored canonical state, or null when nothing was saved yet. */
export async function loadStoredShellState(ctx: Ctx) {
  return loadStored(ctx);
}

async function loadStored(ctx: Ctx) {
  const rows = await ctx.db<typeof schema>().select().from(schema.settings)
    .where(eq(schema.settings.key, STATE_KEY)).limit(1);
  const raw = rows[0]?.value;
  if (!raw) return null;
  try {
    const parsed = storedSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function createShellStateActions() {
  return {
    getShellState: defineAction({
      description:
        "Canonical shell state stored server-side (P1-4): last screen, company ticker, indicator id, market symbol, terminal tab and report id, with a monotonic version and updatedAt. exists=false means nothing was saved yet and the returned values are defaults; the client then migrates its localStorage cache up. A URL hash route present at load takes precedence over this state.",
      request: z.object({}),
      response: shellStateSchema.extend({
        version: z.number(),
        updatedAt: z.string().nullable(),
        exists: z.boolean(),
      }),
      async handler(ctx) {
        const stored = await loadStored(ctx);
        if (!stored) {
          return { ...DEFAULT_STATE, version: 0, updatedAt: null, exists: false };
        }
        return { ...stored, exists: true };
      },
    }),

    saveShellState: defineAction({
      description:
        "Saves the canonical shell state (last screen/ticker/indicator/market symbol/terminal tab/report) server-side, replacing the previous pointer. Last navigation wins; the returned version increments on every save so the client's localStorage cache can tell whether it is stale.",
      request: shellStateSchema,
      response: z.object({ ok: z.boolean(), version: z.number(), updatedAt: z.string() }),
      async handler(ctx, args) {
        const stored = await loadStored(ctx);
        // A shared viewer's navigation is theirs alone: never write
        // it over the owner's canonical last screen (and view access
        // would reject the write anyway). Report the stored version
        // so the client cache stays consistent with the server.
        if (isNonOwnerViewer(ctx)) {
          return {
            ok: true,
            version: stored?.version ?? 0,
            updatedAt: stored?.updatedAt ?? new Date().toISOString(),
          };
        }
        const version = (stored?.version ?? 0) + 1;
        const updatedAt = new Date().toISOString();
        const value = JSON.stringify({ ...args, version, updatedAt });
        await ctx.db<typeof schema>().insert(schema.settings)
          .values({ key: STATE_KEY, value })
          .onConflictDoUpdate({ target: schema.settings.key, set: { value } });
        return { ok: true, version, updatedAt };
      },
    }),
  };
}
