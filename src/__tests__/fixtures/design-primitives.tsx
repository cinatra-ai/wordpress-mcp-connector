// Test-only host-module double: no product classes or variant recipes.
import * as React from "react";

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
