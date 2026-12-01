// Settings › Privacy: the two reporting switches. A build without keys says so instead of
// offering a switch that does nothing.
import { useEffect, useState } from "react";
import { setTelemetry, telemetryStatus, type TelemetryStatus } from "../telemetry";

export function PrivacySetting() {
  const [s, setS] = useState<TelemetryStatus>();
  useEffect(() => { void telemetryStatus().then(setS).catch(() => {}); }, []);
  if (!s) return null;
  const change = (crashes: boolean, usage: boolean) => void setTelemetry(crashes, usage).then(setS).catch(() => {});
  return <section className="settings-section">
    <h2>Privacy</h2>
    {!s.sentry && !s.posthog
      ? <p className="muted">This build has no reporting keys, so it sends nothing.</p>
      : <>
        <p className="muted">Error reports and usage counts help fix what breaks. They never include your prompts, code, file paths or project names. A project already open picks up a change the next time it opens.</p>
        {s.sentry && <label className="small" style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <input type="checkbox" checked={s.crashes} onChange={(e) => change(e.target.checked, s.usage)} />
          Send error and crash reports
        </label>}
        {s.posthog && <label className="small" style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <input type="checkbox" checked={s.usage} onChange={(e) => change(s.crashes, e.target.checked)} />
          Send usage counts
        </label>}
      </>}
  </section>;
}
