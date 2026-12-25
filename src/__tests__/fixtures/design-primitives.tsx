// Test-only host-module double: no product classes or variant recipes.
import * as React from "react";
import { AlertDialog as Radix } from "radix-ui";

export function Alert({ variant = "default", ...props }: React.ComponentProps<"div"> & { variant?: string }) {
  return <div data-slot="alert" data-variant={variant} role="alert" {...props} />;
}

export function AlertTitle(props: React.ComponentProps<"div">) {
  return <div data-slot="alert-title" {...props} />;
}

export function AlertDescription(props: React.ComponentProps<"div">) {
  return <div data-slot="alert-description" {...props} />;
}

export function Badge({ variant = "default", ...props }: React.ComponentProps<"span"> & { variant?: string }) {
  return <span data-slot="badge" data-variant={variant} {...props} />;
}

export function Button({ variant: _variant, size: _size, ...props }: React.ComponentProps<"button"> & {
  variant?: string;
  size?: string;
}) {
  return <button data-slot="button" {...props} />;
}

export function Input(props: React.ComponentProps<"input">) {
  return <input data-slot="input" {...props} />;
}

export function InputGroup(props: React.ComponentProps<"div">) {
  return <div data-slot="input-group" {...props} />;
}

export function InputGroupAddon({ align: _align, ...props }: React.ComponentProps<"div"> & { align?: string }) {
  return <div data-slot="input-group-addon" {...props} />;
}

export function InputGroupInput(props: React.ComponentProps<"input">) {
  return <input data-slot="input-group-input" {...props} />;
}

export function Card({ size = "default", ...props }: React.ComponentProps<"div"> & { size?: string }) {
  return <div data-slot="card" data-size={size} {...props} />;
}

export function CardHeader(props: React.ComponentProps<"div">) {
  return <div data-slot="card-header" {...props} />;
}

export function CardTitle(props: React.ComponentProps<"div">) {
  return <div data-slot="card-title" {...props} />;
}

export function CardDescription(props: React.ComponentProps<"div">) {
  return <div data-slot="card-description" {...props} />;
}

export function CardContent(props: React.ComponentProps<"div">) {
  return <div data-slot="card-content" {...props} />;
}

export function Field(props: React.ComponentProps<"div">) {
  return <div data-slot="field" {...props} />;
}

export function FieldLabel(props: React.ComponentProps<"label">) {
  return <label data-slot="field-label" {...props} />;
}

export function FieldDescription(props: React.ComponentProps<"p">) {
  return <p data-slot="field-description" {...props} />;
}

export function FieldError(props: React.ComponentProps<"div">) {
  return <div data-slot="field-error" role="alert" {...props} />;
}

// The dialog keeps its behaviour (open, close, focus), so it is the real one.
export const AlertDialog = Radix.Root;
export const AlertDialogTrigger = Radix.Trigger;

export function AlertDialogContent(props: React.ComponentProps<typeof Radix.Content>) {
  return (
    <Radix.Portal>
      <Radix.Content data-slot="alert-dialog-content" {...props} />
    </Radix.Portal>
  );
}

export function AlertDialogHeader(props: React.ComponentProps<"div">) {
  return <div data-slot="alert-dialog-header" {...props} />;
}

export function AlertDialogFooter(props: React.ComponentProps<"div">) {
  return <div data-slot="alert-dialog-footer" {...props} />;
}

export function AlertDialogTitle(props: React.ComponentProps<typeof Radix.Title>) {
  return <Radix.Title data-slot="alert-dialog-title" {...props} />;
}

export function AlertDialogDescription(props: React.ComponentProps<typeof Radix.Description>) {
  return <Radix.Description data-slot="alert-dialog-description" {...props} />;
}

export function AlertDialogCancel(props: React.ComponentProps<typeof Radix.Cancel>) {
  return <Radix.Cancel data-slot="alert-dialog-cancel" {...props} />;
}

export function AlertDialogAction({ variant: _variant, ...props }: React.ComponentProps<typeof Radix.Action> & {
  variant?: string;
}) {
  return <Radix.Action data-slot="alert-dialog-action" {...props} />;
}
