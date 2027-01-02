// The /airdrop page's own entry (airdrop.html). It doesn't load the rest of the app.
import React from "react";
import ReactDOM from "react-dom/client";
import { WagmiProvider } from "wagmi";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { config } from "./wagmi.js";
import "./appkit.js";
import "./index.css";
import AirdropPage from "./AirdropPage.jsx";

ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <WagmiProvider config={config}>
      <QueryClientProvider client={new QueryClient()}>
        <AirdropPage />
      </QueryClientProvider>
    </WagmiProvider>
  </React.StrictMode>
);
