"use client";

// The state behind the tabs of the setup page. The status card of the Setup
// tab links to the Connections tab (app-connectors.html §II "Multiple
// connections"), so the selected tab is held here and the link sets it. The
// tabs themselves are the shared ones.

import { createContext, useContext, useState, type ReactNode } from "react";
import { Tabs } from "@cinatra-ai/sdk-ui/tabs";
import { Button } from "@cinatra-ai/design-primitives";

const SelectTab = createContext<(tab: string) => void>(() => {});

export function WordPressSetupTabs({ children }: { children: ReactNode }) {
  const [tab, setTab] = useState("setup");
  return (
    <SelectTab.Provider value={setTab}>
      <Tabs value={tab} onValueChange={setTab} className="w-full">
        {children}
      </Tabs>
    </SelectTab.Provider>
  );
}

export function AllConnectionsLink() {
  const selectTab = useContext(SelectTab);
  return (
    <Button
      type="button"
      variant="link"
      className="h-auto p-0"
      onClick={() => selectTab("connections")}
    >
      All connections &rarr;
    </Button>
  );
}
