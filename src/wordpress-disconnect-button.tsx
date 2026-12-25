"use client";

// Disconnect asks before it acts (app-connectors.html §II, "disconnect
// connection · confirmation"). The dialog is the shared one, with the words of
// the drawing, which hold for any connector.

import { useRef } from "react";
import { Unplug } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
  Button,
  Input,
} from "@cinatra-ai/design-primitives";
import { deleteWordPressInstanceAction } from "./setup-actions";

export function WordPressDisconnectButton({ instanceId }: { instanceId: string }) {
  const formRef = useRef<HTMLFormElement>(null);

  return (
    // The form stays on the page: a submit button inside the dialog goes away
    // with the dialog before the browser sends its form.
    <form ref={formRef} action={deleteWordPressInstanceAction}>
      <Input type="hidden" name="instanceId" value={instanceId} />
      <AlertDialog>
        <AlertDialogTrigger asChild>
          <Button type="button" variant="destructive">
            <Unplug data-icon="inline-start" aria-hidden="true" />
            Disconnect
          </Button>
        </AlertDialogTrigger>
        <AlertDialogContent className="gap-4 p-[16px_18px_15px] data-[size=default]:max-w-[min(400px,calc(100%-2rem))] data-[size=default]:sm:max-w-[400px]">
          <AlertDialogHeader className="block text-left">
            <AlertDialogTitle data-title="confirm" className="w-full border-b border-border pb-[9px] text-base">
              Disconnect connection?
            </AlertDialogTitle>
            <AlertDialogDescription className="mt-2.5">
              Disconnect this connection? It will stop working until you connect it again.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => formRef.current?.requestSubmit()}
            >
              <Unplug data-icon="inline-start" aria-hidden="true" />
              Disconnect
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </form>
  );
}
