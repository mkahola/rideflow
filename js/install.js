// "Install the app" prompt for Android (Chrome's install dialog) and iPhone/iPad
// (Safari has no install dialog: show how to use "Add to Home Screen").
const DISMISS_KEY = "kafferacer-install-dismissed",
  DISMISS_MS = 7 * 24 * 3600 * 1000;

export function isIOS(nav = navigator) {
  const ua = nav.userAgent || "";
  return (
    /iPad|iPhone|iPod/.test(ua) ||
    // iPadOS reports itself as a Mac but has a touch screen.
    (nav.platform === "MacIntel" && nav.maxTouchPoints > 1)
  );
}

export function isStandalone(win = window) {
  return (
    win.navigator.standalone === true ||
    !!win.matchMedia?.("(display-mode: standalone)").matches ||
    !!win.matchMedia?.("(display-mode: fullscreen)").matches
  );
}

function dismissedRecently() {
  try {
    return (
      Date.now() - Number(localStorage.getItem(DISMISS_KEY) || 0) < DISMISS_MS
    );
  } catch {
    return false;
  }
}

function buildBanner(text, actionLabel, onAction) {
  const el = document.createElement("div");
  el.className = "installbanner";
  el.setAttribute("role", "dialog");
  el.setAttribute("aria-label", "Install Kafferacer");
  const img = document.createElement("img");
  img.src = "./assets/rideflow-icon-192.png";
  img.alt = "";
  const msg = document.createElement("div");
  msg.className = "installtext";
  msg.innerHTML = `<b>Install Kafferacer</b><span></span>`;
  msg.lastChild.textContent = text;
  const close = () => {
    try {
      localStorage.setItem(DISMISS_KEY, String(Date.now()));
    } catch {}
    el.remove();
  };
  const buttons = document.createElement("div");
  buttons.className = "installbtns";
  if (actionLabel) {
    const go = document.createElement("button");
    go.type = "button";
    go.className = "installgo";
    go.textContent = actionLabel;
    go.onclick = () => onAction(el, close);
    buttons.append(go);
  }
  const no = document.createElement("button");
  no.type = "button";
  no.className = "installno";
  no.textContent = actionLabel ? "Later" : "Got it";
  no.onclick = close;
  buttons.append(no);
  el.append(img, msg, buttons);
  document.body.append(el);
  // It must not keep covering the zoom buttons and map credits at the bottom.
  setTimeout(() => el.isConnected && close(), 12000);
  return el;
}

export function initInstallPrompt() {
  if (isStandalone() || dismissedRecently()) return;
  if (isIOS()) {
    // Only Safari can add to the home screen on iOS; other browsers there
    // (Chrome, Firefox) can also do it from their share menu on recent iOS.
    buildBanner("Tap the Share button, then “Add to Home Screen”.", null);
    return;
  }
  let banner = null;
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    const deferred = e;
    banner?.remove();
    banner = buildBanner(
      "Add it to your home screen to use it like an app, even offline.",
      "Install",
      async (el, close) => {
        el.remove();
        try {
          await deferred.prompt();
          await deferred.userChoice;
        } catch {}
        close();
      },
    );
  });
  window.addEventListener("appinstalled", () => banner?.remove());
}
