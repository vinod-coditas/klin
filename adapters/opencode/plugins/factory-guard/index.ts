import { Plugin } from "@opencode/plugin";
import { decide } from "./guard.ts"; // copied from factory/guard.ts when the workdir is prepared

// Thin wrapper: all decisions live in guard.ts.
export default Plugin.define({
  id: "factory-guard",
  async setup(ctx: any) {
    const phase = process.env.FACTORY_PHASE ?? "unknown";
    await ctx.permission.hook("evaluate", (ev: any) => {
      const d = decide(phase, ev.action, ev.resources ?? []);
      if (d.deny) {
        ev.effect = "deny";
        ev.message = d.message;
      }
    });
  },
});
