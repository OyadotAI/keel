// Settings navigation exposes trust first and keeps every settings group mounted without tabs.
import { expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
// The layout only asks which section an opener wanted; it needs no store to be drawn.
vi.mock("../../store", () => ({ useStore: { setState: () => undefined } }));
import { SettingsLayout } from "./SettingsLayout";

it("puts trust before all preferences and retains every labelled section in the same page", () => {
  const html = renderToStaticMarkup(<SettingsLayout trust={<h2 id="settings-trust">Project trust</h2>} preferences={<input aria-label="Preference draft" defaultValue="retained" />} devices={<p>Paired phones</p>} claude={<p>Login output</p>} updates={<button>Check for updates</button>} />);
  expect(html).toContain('aria-label="Settings sections"');
  for (const id of ["trust", "preferences", "devices", "claude", "updates"]) expect(html).toContain(`href="#settings-${id}"`);
  expect(html.indexOf('id="settings-trust"')).toBeLessThan(html.indexOf('id="settings-preferences"'));
  for (const text of ["Login output", "Check for updates", "Preference draft", "retained", "Paired phones"]) expect(html).toContain(text);
  expect(html).not.toContain('role="tab"');
  expect(html).toContain('id="settings-preferences" tabindex="-1"');
});
