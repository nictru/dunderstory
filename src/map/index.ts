import type { MapMessage } from "../../contract/protocol";
import { mount } from "./mount";
import "./style.css";
import "./relationships.css";
import "./insights.css";

declare function acquireVsCodeApi(): {
  postMessage(message: MapMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
};

const app = document.getElementById("app");
if (app && typeof acquireVsCodeApi === "function") {
  const api = acquireVsCodeApi();
  mount(app, {
    send: (message) => api.postMessage(message),
    receive(handler) {
      const listener = (event: MessageEvent) => handler(event.data);
      window.addEventListener("message", listener);
      return { dispose: () => window.removeEventListener("message", listener) };
    },
    getState: () => api.getState(),
    setState: (state) => api.setState(state),
  });
}
