# Verify Factory display names and release compatibility using only scratch bundles and stdlib.
import json
import os
import subprocess
import unittest
from test_windows_installer import write_cases
from pathlib import Path
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[2]
CONFIG = ROOT / "desktop/src-tauri/tauri.conf.json"
WORKFLOW = ROOT / ".github/workflows/release.yml"
BUNDLE = Path("desktop/src-tauri/target/universal-apple-darwin/release/bundle")
APP_NAME = "Oya Factory"
APP_IDENTIFIER = "ai.oya.factory"
LEGACY_ARCHIVE = "OyaFactory.app.tar.gz"  # what latest.json names; any name works


class ReleaseBrandingTests(unittest.TestCase):
    """Keep product presentation separate from persistent and published technical identities."""

    def test_factory_namespace_keeps_the_published_feed_and_daemon_filenames(self):
        """The requested Factory namespace keeps existing updater endpoints and sidecar contracts."""
        config = json.loads(CONFIG.read_text())
        self.assertEqual(APP_NAME, config["productName"])
        self.assertEqual(APP_NAME, config["app"]["windows"][0]["title"])
        self.assertEqual(APP_IDENTIFIER, config["identifier"])
        self.assertEqual(["binaries/keel", "binaries/keel-node"], config["bundle"]["externalBin"])
        self.assertEqual(
            ["https://github.com/OyadotAI/keel-releases/releases/latest/download/latest.json"],
            config["plugins"]["updater"]["endpoints"],
        )

    def test_bundle_paths_with_spaces_keep_published_updater_aliases(self):
        """Execute the workflow's real assignments/copies against a disposable branded bundle."""
        lines = [line.strip() for line in WORKFLOW.read_text().splitlines()]
        assignment = next(line for line in lines if line.startswith("app="))
        copies = [line for line in lines if line.startswith('cp "$bundle/macos/')]
        self.assertEqual(2, len(copies))
        with TemporaryDirectory(prefix="oya factory release ") as temporary:
            root = Path(temporary)
            bundle = root / BUNDLE
            (bundle / "macos" / f"{APP_NAME}.app").mkdir(parents=True)
            (root / "out").mkdir()
            for suffix in ("", ".sig"):
                (bundle / "macos" / f"{APP_NAME}.app.tar.gz{suffix}").write_text(suffix or "archive")
            environment = {"PATH": os.defpath, "bundle": str(bundle)}
            subprocess.run(["sh", "-c", assignment + '\ntest -d "$app"'], cwd=root, env=environment, check=True)
            subprocess.run(["sh", "-c", "\n".join(copies)], cwd=root, env=environment, check=True)
            self.assertEqual("archive", (root / "out" / LEGACY_ARCHIVE).read_text())
            self.assertEqual(".sig", (root / "out" / f"{LEGACY_ARCHIVE}.sig").read_text())

    def test_runtime_smoke_uses_the_quoted_branded_bundle_path(self):
        """A space in the displayed product name must remain one runtime-smoke argument."""
        expected = f'node desktop/scripts/runtime-smoke.mjs "{BUNDLE}/macos/{APP_NAME}.app"'
        self.assertIn(expected, WORKFLOW.read_text())

    def test_windows_retains_the_legacy_installer_identity_and_factory_window_title(self):
        """NSIS uses productName for upgrade keys, independently of the bundle identifier."""
        shared = json.loads(CONFIG.read_text())
        windows = json.loads((CONFIG.parent / "tauri.windows.conf.json").read_text())
        self.assertEqual("Keel", windows["productName"])
        self.assertNotIn("app", windows)
        self.assertNotIn("identifier", windows)
        self.assertEqual(APP_NAME, shared["app"]["windows"][0]["title"])
        hook = CONFIG.parent / windows["bundle"]["windows"]["nsis"]["installerHooks"]
        self.assertTrue(hook.is_file())

    def test_windows_shortcut_hooks_keep_ownership_and_lifecycle_guards(self):
        """Pin the native contracts; compilation and real upgrade behavior need Windows coverage."""
        hook = (CONFIG.parent / "factory-installer.nsh").read_text()
        self.assertNotIn("CreateShortcut", hook)
        self.assertNotIn("!define PRODUCTNAME", hook)
        self.assertIn('!insertmacro IsShortcutTarget "${SOURCE}" "$FactoryExecutable"', hook)
        self.assertIn('!insertmacro IsShortcutTarget "${LINK}" "$FactoryExecutable"', hook)
        self.assertIn('!insertmacro IsShortcutTarget "${DESTINATION}" "$FactoryExecutable"', hook)
        self.assertIn('Delete "${SOURCE}"', hook)
        self.assertIn("${If} $FactoryInstalled == 1", hook)
        self.assertIn("${If} $UpdateMode != 1", hook)
        self.assertIn('WriteRegStr SHCTX "${UNINSTKEY}" "DisplayName" "Oya Factory"', hook)
        for name in ("FactoryRenameOwnedShortcut", "FactoryRemoveOwnedShortcut"):
            macro = hook.split(f"!macro {name} ", 1)[1].split("!macroend", 1)[0]
            self.assertEqual(1, macro.count("Push $0"))
            matches = macro.count("!insertmacro IsShortcutTarget")
            self.assertEqual(matches + 1, macro.count("Pop $0"))  # results, then saved register
            for register in ("$1", "$2", "$3"):
                self.assertEqual(1, macro.count(f"Push {register}"))
                self.assertEqual(1, macro.count(f"Pop {register}"))

    def test_windows_contract_checks_run_before_installer_publication(self):
        """A passing native shortcut fixture is required before release artifacts can publish."""
        windows = WORKFLOW.read_text().split("  windows:\n", 1)[1].split("  linux-cli:\n", 1)[0]
        check = "Verify Windows installer shortcut contracts before publication"
        self.assertIn("-p 'test_windows_installer.py'", windows)
        self.assertLess(windows.index(check), windows.index("Upload to the draft"))

    def test_native_shortcut_fixture_uses_windows_path_separators(self):
        """The NSIS fixture must address the same Windows paths as the shipping hooks."""
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            script = root / "cases.nsh"
            write_cases(root, script)
            source = script.read_text()
            self.assertNotIn("$INSTDIR/", source)
            self.assertIn("$INSTDIR\\missing\\failed_rename.factory", source)

    def test_linux_packages_are_built_published_and_only_the_appimage_updates(self):
        """Publishing waits for Linux, and the feed's one Linux entry is the AppImage."""
        workflow = WORKFLOW.read_text()
        self.assertIn("needs: [macos, windows, linux-cli, linux]", workflow)
        self.assertIn("--bundles appimage,deb,rpm", workflow)
        for artifact in ("OyaFactory.AppImage", "OyaFactory.AppImage.sig", "OyaFactory.deb", "OyaFactory.rpm"):
            self.assertIn(f"out/{artifact}", workflow)
        self.assertIn('.platforms["linux-x86_64"] = { signature: $linux, url: ($base + "/OyaFactory.AppImage") }', workflow)
        # A failed Linux job leaves Linux out; it never holds the macOS and Windows release.
        self.assertIn("needs.macos.result == 'success' && needs.windows.result == 'success' && needs.linux-cli.result == 'success'", workflow)
        self.assertIn('[ -f OyaFactory.AppImage.sig ] && linux=', workflow)
        # Each packaged binary's own type marker is checked before anything is uploaded.
        self.assertLess(workflow.index("Each package knows what it is"), workflow.index("cp \"$bundle\"/appimage/*.AppImage out/"))
        # A package install resolves the same entry for its version and never downloads it.
        for target in ("linux-x86_64-deb", "linux-x86_64-rpm"):
            self.assertNotIn(target, workflow)

    def test_every_linux_package_carries_the_software_centre_metadata(self):
        """GNOME Software and KDE Discover list an app from its AppStream file; all three ship one."""
        from xml.etree import ElementTree

        config = json.loads(CONFIG.read_text())
        target = f"/usr/share/metainfo/{APP_IDENTIFIER}.metainfo.xml"
        for package in ("deb", "rpm", "appimage"):
            source = config["bundle"]["linux"][package]["files"][target]
            metainfo = ElementTree.parse(CONFIG.parent / source).getroot()
            self.assertEqual(APP_IDENTIFIER, metainfo.findtext("id"))
            self.assertEqual(APP_NAME, metainfo.findtext("name"))
            # The launchable must name the desktop entry Tauri writes, which is the product name.
            self.assertEqual(f"{APP_NAME}.desktop", metainfo.findtext("launchable"))

    def test_every_referenced_native_icon_ships_in_the_desktop_bundle(self):
        """A regenerated mark must reach each configured native icon format."""
        config = json.loads(CONFIG.read_text())
        for reference in config["bundle"]["icon"]:
            path = CONFIG.parent / reference
            self.assertTrue(path.is_file(), reference)
            self.assertGreater(path.stat().st_size, 0)
