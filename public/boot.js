/*
 * Runs from index.html's <head>, before the app's bundle has downloaded. It does two things the bundle
 * would otherwise do only once it has run:
 * - applies the theme this device last showed the signed-in account, so a dark theme never opens light;
 * - starts the app's first read, its bootstrap, and leaves it on window for src/app/startup-read.ts to
 *   take, with the account record (src/app/account-epoch.ts) it started under. The app takes it only
 *   while that record is unchanged.
 * It does neither when the record says this browser signed out.
 * It is served as written, without the build's transforms, so it uses only what every browser the app
 * supports runs. The service worker installs it with the shell it belongs to. Its names and formats
 * match src/app/storage.ts and src/app/startup-read.ts; tests/shell/startup-read.test.ts runs this file against them.
 */
(function () {
  "use strict";
  // The account record as text, compared whole by the app. None, or blocked storage, is "".
  var epoch = "";
  var record = null;
  try {
    epoch = localStorage.getItem("agent-interface:auth-epoch") || "";
    record = JSON.parse(epoch || "null");
  } catch (error) {
    /* As the app reads it. */
  }
  if (record && record.signedOut) return;
  try {
    var saved = JSON.parse(localStorage.getItem("agent-interface:theme") || "null");
    if (
      saved &&
      record &&
      record.user &&
      saved.user === record.user &&
      (saved.theme === "light" || saved.theme === "dark" || saved.theme === "system")
    )
      document.documentElement.setAttribute("data-theme", saved.theme);
  } catch (error) {
    /* The page's default theme stays until bootstrap answers. */
  }
  try {
    if (window.__wildbotsStartup !== undefined || typeof fetch !== "function") return;
    var path = "/bootstrap?roster=lean";
    var controller = typeof AbortController === "function" ? new AbortController() : null;
    // The same request the app's api() makes for its first GET: no validator, no CSRF token, the cookie.
    var response = fetch("/api" + path, {
      credentials: "same-origin",
      cache: "no-store",
      signal: controller ? controller.signal : undefined,
    });
    // A failure is the app's to handle once it takes the read; until then it is not an unhandled one.
    response.catch(function () {});
    window.__wildbotsStartup = {
      epoch: epoch,
      path: path,
      response: response,
      abort: function () {
        if (controller) controller.abort();
      },
    };
  } catch (error) {
    /* The app reads bootstrap itself, as it does without this file. */
  }
})();
