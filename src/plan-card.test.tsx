// Static markup of the card and the legacy-directive hider. `react-dom/server`
// keeps this a plain string comparison: no DOM, no host, no rendering loop.
import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { LegacyDirectiveHider, PlanCardView } from "./plan-card";
import type { PluginMessageDirectiveProps } from "@get-bb/plugin-sdk/app";
import type { TodoItem } from "./types";

const items: TodoItem[] = [
  { id: "1", text: "Finished", status: "completed" },
  { id: "2", text: "Waiting", status: "pending" },
  { id: "3", text: "Running", status: "in_progress", activeForm: "Running it" },
];

function card(expanded: boolean): string {
  return renderToStaticMarkup(
    <PlanCardView items={items} expanded={expanded} listId="plan-list" onToggle={() => {}} />,
  );
}

describe("PlanCardView", () => {
  it("renders open: header, list and the running step", () => {
    const html = card(true);

    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('aria-controls="plan-list"');
    expect(html).toContain("<ul id=\"plan-list\"");
    expect(html).toContain("Plan · 1/3 complete");
    expect(html).toContain("Running it");
  });

  it("renders closed without the list and without an aria-controls target", () => {
    const html = card(false);

    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("aria-controls");
    expect(html).not.toContain("<ul");
    // The header still names the running step while collapsed.
    expect(html).toContain("Running it");
  });

  it("orders running first and keeps the active form as a sub-line", () => {
    const html = card(true);
    const order = ["Running", "Waiting", "Finished"].map((text) => html.indexOf(text));

    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(html).toContain("tip-row-sub");
  });

  it("is a labelled section with a real button header", () => {
    const html = card(true);

    expect(html).toContain('<section class="tip-inline-plan" aria-label="Plan"');
    expect(html).toContain('type="button"');
    expect(html).toContain('class="tip-header"');
  });
});

const directiveProps = (attributes: Record<string, string>) =>
  ({ attributes, source: "::todo-inline-plan{show=\"plan\"}", message: {} }) as unknown as PluginMessageDirectiveProps;

describe("LegacyDirectiveHider", () => {
  it("hides the old plan marker", () => {
    expect(renderToStaticMarkup(<LegacyDirectiveHider {...directiveProps({ show: "plan" })} />)).toBe("");
  });

  it("hides the attribute-less marker older threads carry", () => {
    expect(renderToStaticMarkup(<LegacyDirectiveHider {...directiveProps({})} />)).toBe("");
  });

  it("shows a directive that asks for something else", () => {
    const html = renderToStaticMarkup(<LegacyDirectiveHider {...directiveProps({ show: "other" })} />);
    expect(html).toContain("todo-inline-plan");
  });
});
