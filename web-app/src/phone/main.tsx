/**
 * Entry point for the Pamet Mobile (sivkit-webview Android / browser phone) app.
 */

import React from "react";
import ReactDOM from "react-dom/client";
import { registerEntityClasses } from "@/app/entityRegistrationHack";
import { registerCanvasViews } from "@/views/viewRegistration";
import { pamet } from "@/app/facade";
import { AppViewState } from "@/views/AppViewState";
import { LOCAL_USER_ID } from "@/app/constants";
import { STORAGE_KEY_PREFERENCE, ThemePreference } from "@/app/theme";
import { MobileApp } from "./MobileApp";
import "./mobile.css";

// Register all Pamet entity & canvas view classes before any store hydration or rendering.
registerEntityClasses();
registerCanvasViews();

// Initialize AppViewState + ThemeManager so DirectRenderer & chrome CSS tokens work seamlessly.
pamet.setAppViewState(new AppViewState({ userId: LOCAL_USER_ID }));

let initialPref = ThemePreference.Auto;
try {
  const saved = localStorage.getItem(STORAGE_KEY_PREFERENCE);
  if (
    saved === ThemePreference.Light ||
    saved === ThemePreference.Dark ||
    saved === ThemePreference.Auto
  ) {
    initialPref = saved;
  }
} catch {
  // ignore
}
pamet.themeManager.initialize(initialPref);

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <MobileApp />
  </React.StrictMode>,
);
