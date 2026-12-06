import "./styles.css";

import { QueryClientProvider } from "@tanstack/solid-query";
import { render } from "solid-js/web";

import App from "./App";
import { createAppQueryClient } from "./app/queryClient";

const queryClient = createAppQueryClient();

const root = document.getElementById("root");

if (!root) {
  throw new Error("Root element not found");
}

render(
  () => (
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  ),
  root,
);
