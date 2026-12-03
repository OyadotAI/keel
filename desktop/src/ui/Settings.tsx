// Settings separates project authority from device preferences without unmounting live controls.
import { UpdateButton } from "./UpdateButton";
import { NotificationSetting } from "./NotificationSetting";
import { BrowserPreference } from "./BrowserPreference";
import { InterfaceSetting } from "./InterfaceSetting";
import { AppearanceSetting } from "./AppearanceSetting";
import { PrivacySetting } from "./PrivacySetting";
import { useStore } from "../store";
import { ClaudeSection, UpdatesSection } from "./SettingsServices";
import { ProjectTrust } from "./settings/ProjectTrust";
import { QuickCommands } from "./settings/QuickCommands";
import { Devices } from "./settings/Devices";
import { SettingsLayout } from "./settings/SettingsLayout";
import { useProjectConnection } from "./settings/connection";
import "./settings/Settings.css";

/** Open at project trust every time while keeping unrelated preferences available offline. */
export function Settings() {
  const project = useStore((s) => (s.active ? s.lanes[s.active]?.project : undefined) ?? s.order[0]);
  const name = useStore((s) => project ? s.projects[project]?.name : undefined);
  const connection = useProjectConnection(project);
  const endpoint = connection.endpoint;
  const unavailable = !project ? "Open a project to manage this setting." : connection.error ? "The project connection is unavailable. Try again in Project trust." : "Connecting to this project…";
  return <div className="settings settings-page">
    <header className="lane-header">
      <div className="lane-heading"><span className="lane-name">Settings</span><span className="muted small">Your project, your preferences.</span></div>
      <UpdateButton />
      <button onClick={() => useStore.setState({ settings: false })}>Done</button>
    </header>
    <SettingsLayout
      trust={<><ProjectTrust key={project ?? "no-project"} project={project} name={name} endpoint={endpoint} error={connection.error} retry={connection.retry} /><QuickCommands key={`quick-${project ?? ""}`} project={project} /></>}
      preferences={<><AppearanceSetting /><NotificationSetting /><InterfaceSetting applyToLane /><BrowserPreference /><PrivacySetting /></>}
      devices={<Devices />}
      claude={endpoint ? <ClaudeSection key={project} ep={endpoint} /> : <p className="muted">{unavailable}</p>}
      updates={<UpdatesSection />}
    />
  </div>;
}
