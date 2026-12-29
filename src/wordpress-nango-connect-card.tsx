"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";
import { useConnectWindow } from "@cinatra-ai/sdk-ui/connect-window";
import type { NangoFrontendConfig } from "@cinatra-ai/sdk-ui/marketplace";
import { toast } from "@cinatra-ai/sdk-ui/toast";
import { PlugConnected } from "@cinatra-ai/sdk-ui/icons";
import {
  Button,
  Field,
  FieldDescription,
  FieldLabel,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@cinatra-ai/design-primitives";
import { LinkIcon } from "lucide-react";

export function WordPressNangoConnectCard({
  nangoFrontendConfig,
  connectionServiceReady,
}: {
  nangoFrontendConfig?: NangoFrontendConfig;
  connectionServiceReady?: boolean;
}) {
  const router = useRouter();
  const open = useConnectWindow();
  const fieldId = useId();
  const [siteUrl, setSiteUrl] = useState("");
  const [pending, setPending] = useState(false);
  const ready = open !== null && (connectionServiceReady ?? Boolean(nangoFrontendConfig?.apiURL));

  async function handleConnect() {
    const normalizedSiteUrl = siteUrl.trim();
    if (pending) {
      return;
    }

    if (!ready || !open) {
      router.push("/configuration/environment?tab=connections");
      return;
    }

    if (!normalizedSiteUrl) {
      toast.error("Enter the WordPress site domain first.");
      return;
    }

    setPending(true);

    try {
      const connect = await open({
        settings: nangoFrontendConfig,
        async onConnected({ providerConfigKey, connectionId }) {
          try {
            const response = await fetch("/api/nango/connections/save", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                connectorKey: "wordpress",
                providerConfigKey,
                connectionId,
                siteUrl: normalizedSiteUrl,
              }),
            });

            if (!response.ok) {
              const payload = (await response.json().catch(() => null)) as { error?: string } | null;
              throw new Error(payload?.error ?? "Unable to save the WordPress connection.");
            }

            setPending(false);
            setSiteUrl("");
            router.refresh();
          } catch (error) {
            setPending(false);
            toast.error(error instanceof Error ? error.message : "Unable to save the WordPress connection.");
          }
        },
        onError(message) {
          setPending(false);
          toast.error(message || "Authorization failed.");
        },
        onClosed() {
          setPending(false);
        },
      });

      const response = await fetch("/api/nango/connect/session", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          connectorKey: "wordpress",
        }),
      });
      const payload = (await response.json().catch(() => null)) as { sessionToken?: string; error?: string } | null;
      if (!response.ok || !payload?.sessionToken) {
        throw new Error(payload?.error ?? "Unable to start the connection flow.");
      }

      connect.setSessionToken(payload.sessionToken);
    } catch (error) {
      setPending(false);
      toast.error(error instanceof Error ? error.message : "Unable to open the connection flow.");
    }
  }

  return (
    // The form of the Setup tab stands on the page, with no card around it
    // (app-connectors.html §II "Multiple connections").
    <div>
      <Field className="gap-1.5">
        <FieldLabel htmlFor={fieldId}>WordPress site domain</FieldLabel>
        <InputGroup>
          <InputGroupAddon>
            <LinkIcon aria-hidden="true" />
          </InputGroupAddon>
          <InputGroupInput
            id={fieldId}
            type="url"
            value={siteUrl}
            onChange={(event) => setSiteUrl(event.target.value)}
            placeholder="https://example.com"
            aria-describedby={`${fieldId}-help`}
            className="font-mono"
          />
        </InputGroup>
        <FieldDescription id={`${fieldId}-help`}>
          Enter your WordPress site domain, then provide the WordPress username and application password in the connection flow.
        </FieldDescription>
      </Field>
      <div className="mt-[22px] flex justify-end">
        <Button type="button" onClick={handleConnect} disabled={pending}>
          {ready ? <PlugConnected data-icon="inline-start" aria-hidden="true" /> : null}
          {pending ? "Opening connection..." : !ready ? "Configure connection service" : "Connect site"}
        </Button>
      </div>
    </div>
  );
}
