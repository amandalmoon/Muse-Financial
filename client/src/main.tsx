import { spaceQueryClient } from "@hatch/space-sdk/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ScreenErrorBoundary } from "./error-boundary";
import { installClientErrorReporting, reportClientError } from "./error-report";
import "./theme.css";

// P2-4: window errors / unhandled rejections go to the store.
installClientErrorReporting();

const rootEl = document.querySelector<HTMLElement>("[data-generated-space-root]");
if (!rootEl) {
  throw new Error("missing generated space root element");
}

// If you edit this file: keep `<QueryClientProvider client={spaceQueryClient}>`
// wrapping the app (every space shares the SDK's QueryClient), and keep
// BOTH the `hatch-space-root` class AND the `data-hatch-space-root`
// attribute on the outer div. The SDK styles select on
// `.hatch-space-root[data-hatch-space-root]` to apply mobile safe-area
// insets (notches, gesture bars, etc.), correct viewport sizing, and the
// hosting header/chrome offsets — dropping either breaks layout silently.
try {
  createRoot(rootEl).render(
    <StrictMode>
      <QueryClientProvider client={spaceQueryClient}>
        <div className="hatch-space-root" data-hatch-space-root>
          {/* Root guard: even an App-level render error lands on the
              recovery screen instead of a blank page. */}
          <ScreenErrorBoundary
            recoverLabel="처음 화면으로 돌아가기"
            onRecover={() => {
              try {
                localStorage.removeItem("fm-workspace");
                // P1-4: also drop the hash route so recovery cannot
                // loop back into the crashed screen; the shell then
                // saves home as the canonical state.
                window.history.replaceState(null, "", "#/home");
              } catch {
                // Restored-workspace memory is a convenience only.
              }
            }}
          >
            <App />
          </ScreenErrorBoundary>
        </div>
      </QueryClientProvider>
    </StrictMode>,
  );
  // Tell the index.html boot watchdog the bundle loaded and mounted,
  // and clear its one-shot auto-retry guard so a future stale-cache
  // incident can retry again.
  (window as unknown as { __fmMounted?: boolean }).__fmMounted = true;
  try {
    sessionStorage.removeItem("fm-boot-reload-at");
  } catch {
    // Loop guard only; storage may be unavailable in the webview.
  }
} catch (error) {
  // Surface a mount failure in the static boot fallback instead of
  // leaving a blank page (the index.html watchdog covers failures
  // before this module even runs).
  console.error("Financial Monitor failed to mount", error);
  reportClientError("mount", error);
  const msg = rootEl.querySelector<HTMLElement>("[data-fm-boot-msg]");
  const btn = rootEl.querySelector<HTMLElement>("[data-fm-boot-reload]");
  if (msg) {
    msg.textContent =
      "화면을 시작하지 못했습니다. 다시 불러오기를 눌러보세요. 저장된 데이터는 그대로입니다.";
  }
  if (btn) btn.hidden = false;
}
