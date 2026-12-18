// @vitest-environment jsdom

import type { DecisionConnectionChoice, DecisionModelSettings } from "@paperclipai/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { DecisionModelSettingsView } from "./DecisionModelSettings";

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompany: null }),
}));

it("shows the saved Jev version only for its connection and the current version for a new choice", () => {
  const choices: DecisionConnectionChoice[] = ["saved", "new"].map(id => ({
    id, grantId: `${id}-grant`, companyId: "company", provider: "openrouter", method: "api_key",
    ownership: "shared", name: `${id} connection`, status: "connected", isDefault: false,
    decisionModel: "typesafe/jev-1.16",
  }));
  const settings: DecisionModelSettings = {
    companyId: "company", enabled: true, allowBackground: true, connectionId: "saved", grantId: "saved-grant",
    provider: "openrouter", model: "typesafe/jev-1.13",
  };
  const page = new DOMParser().parseFromString(renderToStaticMarkup(
    <MemoryRouter>
      <DecisionModelSettingsView settings={settings} choices={choices} saving={false} testing={false}
        result={null} newlyConnectedId={null} onSave={vi.fn()} onAdd={vi.fn()} onTest={vi.fn()} />
    </MemoryRouter>,
  ), "text/html");
  expect(page.querySelector('button[aria-label="saved connection"]')?.textContent).toContain("typesafe/jev-1.13");
  expect(page.querySelector('button[aria-label="new connection"]')?.textContent).toContain("typesafe/jev-1.16");
});
