import "@pulse/panel-ui/styles.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("Missing #root element for Pulse After Effects panel");
}

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
