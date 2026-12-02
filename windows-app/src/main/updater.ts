// Automatic updates via electron-updater. The app checks the GitHub Releases of
// the configured repo for a newer version, downloads it in the background, and
// installs it when the app quits (checkForUpdatesAndNotify also shows a system
// notification when the download is ready).
//
// Publishing flow (see README): `npm run package` produces the installer plus a
// latest.yml manifest in dist-installer/ — upload BOTH to a GitHub release
// tagged v<version> on the repo below, and running installs will pick it up.

import { app } from "electron";

const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000; // every 4 hours

export function setupAutoUpdater(): void {
  // Updates only make sense for the installed build — a dev run (`npm start`)
  // has no installation to replace.
  if (!app.isPackaged) {
    console.log("[updater] dev run — auto-update disabled");
    return;
  }

  // electron-updater is loaded lazily so a missing/broken module can never take
  // the whole app down with it.
  let autoUpdater: typeof import("electron-updater").autoUpdater;
  try {
    autoUpdater = require("electron-updater").autoUpdater;
  } catch (error) {
    console.error("[updater] electron-updater unavailable:", (error as Error).message);
    return;
  }

  autoUpdater.autoDownload = true;
  // Install the downloaded update silently the next time the user quits Clicky.
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on("update-available", (info) => {
    console.log(`[updater] update available: ${info.version}`);
  });
  autoUpdater.on("update-downloaded", (info) => {
    console.log(`[updater] update downloaded: ${info.version} — installs on quit`);
  });
  autoUpdater.on("error", (error) => {
    // Never let update failures disturb the app — just log them.
    console.error("[updater] error:", error?.message ?? error);
  });

  const check = () => {
    autoUpdater.checkForUpdatesAndNotify().catch((error) => {
      console.error("[updater] check failed:", (error as Error).message);
    });
  };

  // First check shortly after launch (not immediately, to keep startup snappy),
  // then periodically while the tray app keeps running for days.
  setTimeout(check, 30_000);
  setInterval(check, UPDATE_CHECK_INTERVAL_MS);
}
