import type { ComponentProps } from "react";
import { cn } from "../../lib/utils";
import { Icon } from "../Icon";
import { Button } from "./button";

/**
 * The one way a sheet closes: a round X at the start of its header. A sheet painted in the raised
 * surface passes another background so the circle still shows.
 */
export function CloseButton({
  label,
  className,
  ...props
}: Omit<ComponentProps<typeof Button>, "aria-label" | "children"> & { label: string }) {
  return (
    <Button
      type="button"
      {...props}
      className={cn(
        "close-button grid h-[44px] w-[44px] shrink-0 place-items-center rounded-full border-0 bg-raised p-0 hover:enabled:bg-accent-soft",
        className,
      )}
      aria-label={label}
    >
      <Icon name="close" />
    </Button>
  );
}
