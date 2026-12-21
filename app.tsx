import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { TODO_DIRECTIVE_ID } from "./src/contract";
import { LegacyDirectiveHider, TodoTimelinePortal } from "./src/plan-card";
import "./app.css";

export default definePluginApp((app) => {
  // The card lives at the end of the thread's timeline; the composer banner is
  // only the anchor that carries the plugin scope and hosts the portal.
  app.composer.customize({
    id: "todo-inline-plan",
    scopes: ["thread"],
    banners: [{ id: "timeline-plan", chrome: "bare", component: TodoTimelinePortal }],
  });
  // Old transcripts still contain the marker; swallow it instead of showing it.
  app.slots.messageDirective({ id: TODO_DIRECTIVE_ID, component: LegacyDirectiveHider });
});
